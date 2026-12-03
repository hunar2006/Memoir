import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const LOCK_FILE_NAME = ".write.lock";
export const LOCK_RECOVERY_GUARD_NAME = ".write.lock.recover";
export const LOCK_TIMEOUT_CODE = "LOCK_TIMEOUT" as const;

export const LOCK_DEFAULTS = {
  /** Maximum wait before failing with LOCK_TIMEOUT (SPEC 3 item 5 proposal). */
  waitTimeoutMs: 5_000,
  /** Age after which an unrefreshed lock or recovery guard is considered stale. */
  staleThresholdMs: 30_000,
  /** Interval at which the lock owner refreshes the lock timestamp while active. */
  refreshIntervalMs: 5_000,
  /** Base sleep interval between acquisition retries while waiting. */
  retryIntervalMs: 25,
  /** Maximum retry attempts for transient Windows filesystem errors. */
  fsRetryAttempts: 5,
  /** Delay between retries for transient Windows filesystem errors. */
  fsRetryDelayMs: 15,
} as const;

export interface WriteLockOptions {
  waitTimeoutMs?: number;
  staleThresholdMs?: number;
  refreshIntervalMs?: number;
  retryIntervalMs?: number;
  fsRetryAttempts?: number;
  fsRetryDelayMs?: number;
}

export class LockTimeoutError extends Error {
  readonly code = LOCK_TIMEOUT_CODE;

  constructor(waitTimeoutMs: number) {
    super(`Timed out waiting for write lock after ${waitTimeoutMs}ms.`);
    this.name = "LockTimeoutError";
  }
}

interface ResolvedLockConfig {
  waitTimeoutMs: number;
  staleThresholdMs: number;
  refreshIntervalMs: number;
  retryIntervalMs: number;
  fsRetryAttempts: number;
  fsRetryDelayMs: number;
}

interface LockPayload {
  pid: number;
  timestamp: string;
  token: string;
}

interface ParsedLock {
  pid: number | null;
  timestamp: string;
  timestampMs: number;
  token: string | null;
}

interface InspectedFile {
  raw: string;
  mtimeMs: number;
  parsed: ParsedLock | null;
}

const TRANSIENT_FS_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

const ISO_TIMESTAMP_RE =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/;

function assertNonNegativeFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number.`);
  }
  return value;
}

function assertPositiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number.`);
  }
  return value;
}

function resolveConfig(options?: WriteLockOptions): ResolvedLockConfig {
  const waitTimeoutMs = assertNonNegativeFinite(
    options?.waitTimeoutMs ?? LOCK_DEFAULTS.waitTimeoutMs,
    "waitTimeoutMs",
  );
  const staleThresholdMs = assertPositiveFinite(
    options?.staleThresholdMs ?? LOCK_DEFAULTS.staleThresholdMs,
    "staleThresholdMs",
  );
  const defaultRefreshMs =
    options?.staleThresholdMs !== undefined
      ? Math.min(
          LOCK_DEFAULTS.refreshIntervalMs,
          Math.max(1, Math.floor(staleThresholdMs / 3)),
        )
      : LOCK_DEFAULTS.refreshIntervalMs;
  const refreshIntervalMs = assertPositiveFinite(
    options?.refreshIntervalMs ?? defaultRefreshMs,
    "refreshIntervalMs",
  );
  const retryIntervalMs = assertNonNegativeFinite(
    options?.retryIntervalMs ?? LOCK_DEFAULTS.retryIntervalMs,
    "retryIntervalMs",
  );
  const fsRetryAttempts = Math.floor(
    assertNonNegativeFinite(
      options?.fsRetryAttempts ?? LOCK_DEFAULTS.fsRetryAttempts,
      "fsRetryAttempts",
    ),
  );
  const fsRetryDelayMs = assertNonNegativeFinite(
    options?.fsRetryDelayMs ?? LOCK_DEFAULTS.fsRetryDelayMs,
    "fsRetryDelayMs",
  );

  return {
    waitTimeoutMs,
    staleThresholdMs,
    refreshIntervalMs,
    retryIntervalMs,
    fsRetryAttempts,
    fsRetryDelayMs,
  };
}

function isErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === code
  );
}

function isTransientFsError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string" &&
    TRANSIENT_FS_ERROR_CODES.has((err as { code: string }).code)
  );
}

async function withTransientFsRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number,
  delayMs: number,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (err) {
      if (!isTransientFsError(err) || attempt >= maxRetries) {
        throw err;
      }
      attempt += 1;
      if (delayMs > 0) {
        await delay(delayMs);
      }
    }
  }
}

function formatLockPayload(
  pid: number,
  timestampMs: number,
  token: string,
): string {
  const payload: LockPayload = {
    pid,
    timestamp: new Date(timestampMs).toISOString(),
    token,
  };
  return `${JSON.stringify(payload)}\n`;
}

function parseLockContent(raw: string): ParsedLock | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.timestamp === "string") {
        const timestampMs = Date.parse(record.timestamp);
        if (Number.isFinite(timestampMs)) {
          return {
            pid: typeof record.pid === "number" ? record.pid : null,
            timestamp: record.timestamp,
            timestampMs,
            token: typeof record.token === "string" ? record.token : null,
          };
        }
      }
    }
  } catch {
    // Fall through to plain-text ISO timestamp extraction.
  }

  const match = ISO_TIMESTAMP_RE.exec(raw);
  if (match) {
    const timestampMs = Date.parse(match[0]);
    if (Number.isFinite(timestampMs)) {
      return {
        pid: null,
        timestamp: match[0],
        timestampMs,
        token: null,
      };
    }
  }

  return null;
}

function isStale(
  inspected: InspectedFile,
  nowMs: number,
  staleThresholdMs: number,
): boolean {
  const referenceMs =
    inspected.parsed !== null
      ? inspected.parsed.timestampMs
      : inspected.mtimeMs;
  return nowMs - referenceMs > staleThresholdMs;
}

async function unlinkIfExists(
  filePath: string,
  fsRetryAttempts: number,
  fsRetryDelayMs: number,
): Promise<void> {
  await withTransientFsRetry(
    async () => {
      try {
        await fs.unlink(filePath);
      } catch (err) {
        if (isErrorCode(err, "ENOENT")) {
          return;
        }
        throw err;
      }
    },
    fsRetryAttempts,
    fsRetryDelayMs,
  );
}

async function tryCreateExclusiveFile(
  filePath: string,
  content: string,
  fsRetryAttempts: number,
  fsRetryDelayMs: number,
): Promise<boolean> {
  return withTransientFsRetry(
    async () => {
      let created = false;
      let fh: FileHandle | undefined;
      try {
        fh = await fs.open(filePath, "wx");
        created = true;
        await fh.writeFile(content, "utf8");
        await fh.close();
        fh = undefined;
        return true;
      } catch (err) {
        if (fh !== undefined) {
          await fh.close().catch(() => {});
        }
        if (!created && isErrorCode(err, "EEXIST")) {
          return false;
        }
        if (created) {
          await unlinkIfExists(filePath, fsRetryAttempts, fsRetryDelayMs).catch(
            () => {},
          );
        }
        throw err;
      }
    },
    fsRetryAttempts,
    fsRetryDelayMs,
  );
}

async function inspectFile(
  filePath: string,
  fsRetryAttempts: number,
  fsRetryDelayMs: number,
): Promise<InspectedFile | null> {
  return withTransientFsRetry(
    async () => {
      let fh: FileHandle | undefined;
      try {
        fh = await fs.open(filePath, "r");
        const [buf, stat] = await Promise.all([fh.readFile(), fh.stat()]);
        const raw = buf.toString("utf8");
        return {
          raw,
          mtimeMs: stat.mtimeMs,
          parsed: parseLockContent(raw),
        };
      } catch (err) {
        if (isErrorCode(err, "ENOENT")) {
          return null;
        }
        throw err;
      } finally {
        if (fh !== undefined) {
          await fh.close().catch(() => {});
        }
      }
    },
    fsRetryAttempts,
    fsRetryDelayMs,
  );
}

async function releaseFileIfOwned(
  filePath: string,
  ownerToken: string,
  fsRetryAttempts: number,
  fsRetryDelayMs: number,
): Promise<void> {
  const inspected = await inspectFile(
    filePath,
    fsRetryAttempts,
    fsRetryDelayMs,
  );
  if (inspected === null || inspected.parsed?.token !== ownerToken) {
    return;
  }
  await unlinkIfExists(filePath, fsRetryAttempts, fsRetryDelayMs);
}

async function refreshLockIfOwned(
  lockPath: string,
  pid: number,
  ownerToken: string,
  fsRetryAttempts: number,
  fsRetryDelayMs: number,
): Promise<boolean> {
  return withTransientFsRetry(
    async () => {
      let fh: FileHandle | undefined;
      try {
        fh = await fs.open(lockPath, "r+");
      } catch (err) {
        if (isErrorCode(err, "ENOENT")) {
          return false;
        }
        throw err;
      }
      try {
        const existingBuf = await fh.readFile();
        const parsed = parseLockContent(existingBuf.toString("utf8"));
        if (parsed?.token !== ownerToken) {
          return false;
        }
        const nextPayload = Buffer.from(
          formatLockPayload(pid, Date.now(), ownerToken),
          "utf8",
        );
        let offset = 0;
        while (offset < nextPayload.length) {
          const { bytesWritten } = await fh.write(
            nextPayload,
            offset,
            nextPayload.length - offset,
            offset,
          );
          if (bytesWritten === 0) {
            break;
          }
          offset += bytesWritten;
        }
        if (existingBuf.length > nextPayload.length) {
          await fh.truncate(nextPayload.length);
        }
        return true;
      } finally {
        await fh.close().catch(() => {});
      }
    },
    fsRetryAttempts,
    fsRetryDelayMs,
  );
}

async function tryRecoverStaleLock(
  lockPath: string,
  guardPath: string,
  observedRaw: string,
  ownerToken: string,
  config: ResolvedLockConfig,
): Promise<boolean> {
  const guardToken = randomUUID();
  const guardPayload = formatLockPayload(process.pid, Date.now(), guardToken);

  const acquiredGuard = await tryCreateExclusiveFile(
    guardPath,
    guardPayload,
    config.fsRetryAttempts,
    config.fsRetryDelayMs,
  );

  if (!acquiredGuard) {
    const inspectedGuard = await inspectFile(
      guardPath,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    );
    if (
      inspectedGuard !== null &&
      isStale(inspectedGuard, Date.now(), config.staleThresholdMs)
    ) {
      const recheckedGuard = await inspectFile(
        guardPath,
        config.fsRetryAttempts,
        config.fsRetryDelayMs,
      );
      if (
        recheckedGuard !== null &&
        recheckedGuard.raw === inspectedGuard.raw &&
        isStale(recheckedGuard, Date.now(), config.staleThresholdMs)
      ) {
        await unlinkIfExists(
          guardPath,
          config.fsRetryAttempts,
          config.fsRetryDelayMs,
        );
      }
    }
    return false;
  }

  try {
    const currentLock = await inspectFile(
      lockPath,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    );

    if (currentLock === null) {
      const freshPayload = formatLockPayload(
        process.pid,
        Date.now(),
        ownerToken,
      );
      return await tryCreateExclusiveFile(
        lockPath,
        freshPayload,
        config.fsRetryAttempts,
        config.fsRetryDelayMs,
      );
    }

    if (
      currentLock.raw !== observedRaw ||
      !isStale(currentLock, Date.now(), config.staleThresholdMs)
    ) {
      return false;
    }

    await unlinkIfExists(
      lockPath,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    );

    const freshPayload = formatLockPayload(process.pid, Date.now(), ownerToken);
    return await tryCreateExclusiveFile(
      lockPath,
      freshPayload,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    );
  } finally {
    await releaseFileIfOwned(
      guardPath,
      guardToken,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    ).catch(() => {});
  }
}

/**
 * Runs `callback` while holding the exclusive write lock `<storePath>/.write.lock`.
 *
 * Refreshes the lock timestamp periodically while active, recovers stale locks via
 * `<storePath>/.write.lock.recover`, and throws `LockTimeoutError` (code `LOCK_TIMEOUT`)
 * if the lock cannot be acquired within the wait limit.
 */
export async function withWriteLock<T>(
  storePath: string,
  callback: () => Promise<T> | T,
  options?: WriteLockOptions,
): Promise<T> {
  const config = resolveConfig(options);
  const lockPath = path.join(storePath, LOCK_FILE_NAME);
  const guardPath = path.join(storePath, LOCK_RECOVERY_GUARD_NAME);
  const ownerToken = randomUUID();
  const deadline = performance.now() + config.waitTimeoutMs;

  while (true) {
    const payload = formatLockPayload(process.pid, Date.now(), ownerToken);
    const acquired = await tryCreateExclusiveFile(
      lockPath,
      payload,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    );
    if (acquired) {
      break;
    }

    const inspected = await inspectFile(
      lockPath,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    );
    if (inspected === null) {
      if (performance.now() >= deadline) {
        throw new LockTimeoutError(config.waitTimeoutMs);
      }
      continue;
    }

    if (isStale(inspected, Date.now(), config.staleThresholdMs)) {
      const recovered = await tryRecoverStaleLock(
        lockPath,
        guardPath,
        inspected.raw,
        ownerToken,
        config,
      );
      if (recovered) {
        break;
      }
    }

    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) {
      throw new LockTimeoutError(config.waitTimeoutMs);
    }

    const jitterMs =
      config.retryIntervalMs > 0
        ? Math.floor(
            Math.random() * Math.max(1, Math.floor(config.retryIntervalMs / 2)),
          )
        : 0;
    const sleepMs = Math.min(remainingMs, config.retryIntervalMs + jitterMs);
    if (sleepMs > 0) {
      await delay(sleepMs);
    }
  }

  let released = false;
  let inFlightRefresh: Promise<void> | null = null;

  const timer = setInterval(() => {
    if (released || inFlightRefresh !== null) {
      return;
    }
    const run = refreshLockIfOwned(
      lockPath,
      process.pid,
      ownerToken,
      config.fsRetryAttempts,
      config.fsRetryDelayMs,
    )
      .then((stillOwned) => {
        if (!stillOwned) {
          clearInterval(timer);
        }
      })
      .catch(() => {
        // Ignore transient refresh failures; next interval tick retries while owned.
      })
      .finally(() => {
        if (inFlightRefresh === run) {
          inFlightRefresh = null;
        }
      });
    inFlightRefresh = run;
  }, config.refreshIntervalMs);

  timer.unref();

  let callbackFailed = false;
  try {
    return await callback();
  } catch (err) {
    callbackFailed = true;
    throw err;
  } finally {
    released = true;
    clearInterval(timer);
    if (inFlightRefresh !== null) {
      await inFlightRefresh;
    }
    try {
      await releaseFileIfOwned(
        lockPath,
        ownerToken,
        config.fsRetryAttempts,
        config.fsRetryDelayMs,
      );
    } catch (releaseErr) {
      if (!callbackFailed) {
        throw releaseErr;
      }
    }
  }
}
