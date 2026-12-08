import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LOCK_FILE_NAME,
  LockLostError,
  LockTimeoutError,
  withLegacyWriteLock,
} from "../../src/store/lock.js";
import {
  acquireSingletonLock,
  closeAllOsWriteLocks,
  OS_LOCK_DIR_NAME,
  withOsWriteLock,
} from "../../src/store/os-lock.js";

const SOURCE_LOADER = new URL("../tools/source-loader.mjs", import.meta.url);
const REGISTER_LOADER =
  "data:text/javascript," +
  encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(SOURCE_LOADER.href)});`,
  );
const OS_LOCK_URL = pathToFileURL(
  path.resolve("src/store/os-lock.ts"),
).href;

let store: string;

beforeEach(async () => {
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-oslock-"));
});

afterEach(async () => {
  closeAllOsWriteLocks();
  await fs.rm(store, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

function spawnTs(code: string) {
  return spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      "--import",
      REGISTER_LOADER,
      "--input-type=module",
      "-e",
      code,
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
}

describe("OS-backed SQLite write lock (D-92)", () => {
  it("tracks pooled write and singleton locks without DatabaseSync.isOpen", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      DatabaseSync.prototype,
      "isOpen",
    );
    Object.defineProperty(DatabaseSync.prototype, "isOpen", {
      configurable: true,
      get() {
        throw new Error("DatabaseSync.isOpen is unavailable");
      },
    });
    try {
      await withOsWriteLock(store, (lock) => lock.assertHeld(), {
        keepWarmMs: 1_000,
      });
      await withOsWriteLock(store, (lock) => lock.assertHeld());
      const singleton = await acquireSingletonLock(
        path.join(store, "singleton.sqlite"),
      );
      expect(singleton).not.toBeNull();
      try {
        expect(singleton?.isHeld).toBe(true);
      } finally {
        singleton?.release();
      }
      expect(singleton?.isHeld).toBe(false);
    } finally {
      if (descriptor)
        Object.defineProperty(DatabaseSync.prototype, "isOpen", descriptor);
      else Reflect.deleteProperty(DatabaseSync.prototype, "isOpen");
    }
  });

  it("acquires, checks assertHeld, and rejects assertHeld after release", async () => {
    let escapedLock: { assertHeld(): Promise<void> } | undefined;
    const value = await withOsWriteLock(
      store,
      async (lock) => {
        await lock.assertHeld();
        escapedLock = lock;
        return 42;
      },
      { sentinelIdleMs: 0 },
    );
    expect(value).toBe(42);
    await expect(escapedLock!.assertHeld()).rejects.toBeInstanceOf(
      LockLostError,
    );
  });

  it("serializes 3 concurrent child processes with 0 timeouts and 0 lost updates", async () => {
    const counterFile = path.join(store, "counter.txt");
    await fs.writeFile(counterFile, "0", "utf8");
    const perWorker = 15;
    const workerCode = `
      import fs from "node:fs/promises";
      import { withOsWriteLock, closeAllOsWriteLocks } from ${JSON.stringify(OS_LOCK_URL)};
      const store = ${JSON.stringify(store)};
      const counter = ${JSON.stringify(counterFile)};
      for (let i = 0; i < ${perWorker}; i += 1) {
        await withOsWriteLock(store, async (lock) => {
          await lock.assertHeld();
          const cur = Number(await fs.readFile(counter, "utf8"));
          await fs.writeFile(counter, String(cur + 1), "utf8");
        }, { waitTimeoutMs: 10_000, sentinelIdleMs: 0 });
      }
      closeAllOsWriteLocks();
    `;

    const children = [0, 1, 2].map(() => spawnTs(workerCode));
    const codes = await Promise.all(
      children.map(
        (child) =>
          new Promise<{ code: number | null; stderr: string }>((resolve) => {
            let stderr = "";
            child.stderr.on("data", (d: Buffer) => {
              stderr += d.toString("utf8");
            });
            child.once("exit", (code) => resolve({ code, stderr }));
          }),
      ),
    );
    for (const c of codes) {
      expect(c.code, c.stderr).toBe(0);
    }
    expect(Number(await fs.readFile(counterFile, "utf8"))).toBe(perWorker * 3);
  }, 30_000);

  it("recovers in under 1,000 ms after a writer process is hard-killed", async () => {
    const holderCode = `
      import { withOsWriteLock } from ${JSON.stringify(OS_LOCK_URL)};
      await withOsWriteLock(${JSON.stringify(store)}, async () => {
        process.stdout.write("LOCKED\\n");
        await new Promise(() => {});
      }, { sentinelIdleMs: 0 });
    `;
    const child = spawnTs(holderCode);
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(
        () => reject(new Error(`Holder never locked: ${stderr}`)),
        10_000,
      );
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
        if (stdout.includes("LOCKED")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Holder exited early (${code}): ${stderr}`));
      });
    });

    // Hard kill the holder while it holds the SQLite exclusive lock + sentinel.
    const exited = new Promise<void>((resolve) =>
      child.once("exit", () => resolve()),
    );
    child.kill("SIGKILL");
    await exited;

    // Immediate acquisition must succeed well under the 1,000 ms target.
    const t0 = performance.now();
    await withOsWriteLock(
      store,
      async (lock) => {
        await lock.assertHeld();
      },
      { waitTimeoutMs: 2_000, sentinelIdleMs: 0 },
    );
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1_000);
  }, 20_000);

  it("respects an active legacy .write.lock and retires a stale one", async () => {
    const legacyPath = path.join(store, LOCK_FILE_NAME);
    // Fresh legacy lock (no lock: "os-v1" tag) must block OS lock until timeout.
    await fs.writeFile(
      legacyPath,
      JSON.stringify({
        pid: 999999,
        timestamp: new Date().toISOString(),
        token: "legacy-token-1",
      }),
      "utf8",
    );
    await expect(
      withOsWriteLock(store, () => "nope", {
        waitTimeoutMs: 120,
        staleThresholdMs: 30_000,
        sentinelIdleMs: 0,
      }),
    ).rejects.toBeInstanceOf(LockTimeoutError);

    // Stale legacy lock (> 30 s old) must be retired cleanly.
    await fs.writeFile(
      legacyPath,
      JSON.stringify({
        pid: 999999,
        timestamp: new Date(Date.now() - 60_000).toISOString(),
        token: "legacy-token-2",
      }),
      "utf8",
    );
    const result = await withOsWriteLock(store, () => "recovered", {
      waitTimeoutMs: 1_000,
      staleThresholdMs: 30_000,
      sentinelIdleMs: 0,
    });
    expect(result).toBe("recovered");
  });

  it("causes a legacy v0.2.3 withLegacyWriteLock to fail safe while os-v1 sentinel is fresh", async () => {
    await withOsWriteLock(
      store,
      async () => {
        await expect(
          withLegacyWriteLock(store, () => "should-not-enter", {
            waitTimeoutMs: 120,
            staleThresholdMs: 30_000,
          }),
        ).rejects.toBeInstanceOf(LockTimeoutError);
      },
      { sentinelIdleMs: 0 },
    );
  });

  it("enforces exclusive singleton lock via acquireSingletonLock", async () => {
    const lockFile = path.join(store, OS_LOCK_DIR_NAME, "singleton.sqlite");
    const first = await acquireSingletonLock(lockFile, 0);
    expect(first).not.toBeNull();
    expect(first!.isHeld).toBe(true);

    const second = await acquireSingletonLock(lockFile, 0);
    expect(second).toBeNull();

    first!.release();
    expect(first!.isHeld).toBe(false);

    const third = await acquireSingletonLock(lockFile, 0);
    expect(third).not.toBeNull();
    third!.release();
  });
});
