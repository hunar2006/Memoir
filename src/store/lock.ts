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
export type WriteLockOptions = Partial<LockConfig>;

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

const GUARD_MARKER_PATTERN =
  /^\.write\.lock\.guard\.(\d+)\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const NEXT = ".write.lock.next";
const RETIRED = ".write.lock.retired";
const TRANSIENT_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);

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
 * Holds .write.lock until callback settlement. All mutations use a short-lived
 * guard whose unique child directory binds renames to that guard generation.
 */
export async function withWriteLock<T>(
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
  let timer: NodeJS.Timeout | undefined;
  let refresh: Promise<void> | undefined;
  let refreshFailure: { error: unknown } | undefined;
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

  async function guardAvailable(deadline: Deadline): Promise<boolean> {
    const entries = await retry(
      () => ifMissing(() => fs.readdir(guardPath)),
      deadline,
    );
    if (!entries) return true;
    if (entries.length > 0) {
      const marker = entries[0];
      const match = GUARD_MARKER_PATTERN.exec(marker);
      if (entries.length !== 1 || !match) {
        throw new Error("Unrecognized write lock guard contents.");
      }
      if (Date.now() - Number(match[1]) < staleThresholdMs) return false;
      await removeMarker(path.join(guardPath, marker), deadline);
    }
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
    return withCleanup(
      async () => {
        await retry(() => fs.mkdir(marker), deadline);
        try {
          await retry(async () => {
            if (performance.now() - preparedAt >= staleThresholdMs)
              throw new LockLostError();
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
          if (code(error) !== "EEXIST" && code(error) !== "ENOTEMPTY")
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
            throw new LockLostError();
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
    );
  }

  async function waitForRetry(deadline: Deadline): Promise<void> {
    const jitter = (Math.random() * config.retryIntervalMs) / 2;
    const ms = Math.min(config.retryIntervalMs + jitter, remaining(deadline));
    if (ms > 0) await delay(ms);
  }

  async function useGuard(
    action: (guard: Guard) => Promise<void>,
  ): Promise<void> {
    const deadline = {
      at: performance.now() + staleThresholdMs,
      error: () => new LockLostError(),
    };
    while (!(await tryGuard(action, deadline))) await waitForRetry(deadline);
  }

  async function inspectLock(deadline?: Deadline) {
    const raw = await retry(
      () => ifMissing(() => fs.readFile(lockPath, "utf8")),
      deadline,
    );
    if (raw === undefined) return;
    const parsed = parseRecord(raw);
    if (parsed) return parsed;
    const stat = await retry(
      () => ifMissing(() => fs.stat(lockPath)),
      deadline,
    );
    if (stat) return { timestamp: stat.mtimeMs, token: undefined };
  }

  function isStale(record: { timestamp: number }): boolean {
    return Date.now() - record.timestamp >= staleThresholdMs;
  }

  function payload(): string {
    return `${JSON.stringify({
      pid: process.pid,
      timestamp: new Date(Date.now()).toISOString(),
      token,
    })}\n`;
  }

  async function retireLock(guard: Guard, deadline?: Deadline): Promise<void> {
    const retired = path.join(guard.marker, RETIRED);
    // Removing the exact marker fences this destination even if the old guard resumes.
    try {
      await retry(() => fs.rename(lockPath, retired), deadline);
    } catch (error) {
      if (code(error) === "ENOENT") throw new LockLostError();
      throw error;
    }
  }

  async function acquire(guard: Guard): Promise<void> {
    const current = await inspectLock(wait);
    if (current && !isStale(current)) return;
    if (current) await retireLock(guard, wait);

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

    let initialized = false;
    await withCleanup(
      async () => {
        await withCleanup(
          async () => {
            remaining(wait);
            leaseIssuedAt = performance.now();
            await handle.writeFile(payload(), "utf8");
          },
          () => handle.close(),
        );
        initialized = true;
        acquired = true;
        await guard.assertActive();
      },
      async () => {
        // An incomplete record has no reliable token. Only its original guard may retire it.
        if (!initialized) await retireLock(guard);
      },
    );
  }

  function checkLease(): void {
    if (ended || performance.now() - leaseIssuedAt >= staleThresholdMs) {
      throw new LockLostError();
    }
    if (refreshFailure) throw refreshFailure.error;
  }

  async function checkOwner(): Promise<void> {
    if ((await inspectLock())?.token !== token) throw new LockLostError();
  }

  function startHeartbeat(): void {
    timer = setInterval(() => {
      if (refresh) return;
      refresh = useGuard(async (guard) => {
        checkLease();
        await checkOwner();
        const next = path.join(guard.marker, NEXT);
        const issuedAt = performance.now();
        await retry(() => fs.writeFile(next, payload(), { flag: "wx" }));
        await retry(async () => {
          checkLease();
          try {
            await fs.rename(next, lockPath);
          } catch (error) {
            if (code(error) === "ENOENT") throw new LockLostError();
            throw error;
          }
        });
        leaseIssuedAt = issuedAt;
      })
        .catch((error: unknown) => {
          refreshFailure = { error };
          clearInterval(timer);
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
        if (match && Date.now() - Number(match[1]) >= staleThresholdMs) {
          const stage = path.join(storePath, name);
          await removeMarker(path.join(stage, name), wait);
          await retry(() => ifMissing(() => fs.rmdir(stage)), wait);
        }
      }

      while (!acquired) {
        await tryGuard(acquire, wait, async () => {
          const current = await inspectLock(wait);
          return !current || isStale(current);
        });
        if (!acquired) await waitForRetry(wait);
      }

      checkLease();
      startHeartbeat();
      remaining(wait);
      return await callback({
        async assertHeld() {
          checkLease();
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

      const expired = performance.now() - leaseIssuedAt >= staleThresholdMs;
      await withCleanup(
        () =>
          useGuard(async (guard) => {
            await checkOwner();
            await retireLock(guard);
          }),
        async () => {
          if (refreshFailure) throw refreshFailure.error;
          if (expired) throw new LockLostError();
        },
      );
    },
  );
}
