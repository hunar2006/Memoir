import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCK_DEFAULTS,
  LOCK_FILE_NAME,
  LOCK_RECOVERY_GUARD_NAME,
  LOCK_TIMEOUT_CODE,
  LockTimeoutError,
  withWriteLock,
} from "../../../src/store/lock.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.join(TEST_DIR, "worker.mjs");

function spawnWorker(args: string[]): ChildProcessWithoutNullStreams {
  return spawn(
    process.execPath,
    ["--experimental-strip-types", WORKER_SCRIPT, ...args],
    {
      env: { ...process.env, MEMOIR_LEGACY_LOCK: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

function waitForStdoutLine(
  child: ChildProcessWithoutNullStreams,
  prefix: string,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for "${prefix}" from worker. stdout="${stdoutBuf}" stderr="${stderrBuf}"`,
        ),
      );
    }, timeoutMs);

    const onStdout = (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      for (const line of lines) {
        if (line.startsWith(prefix)) {
          cleanup();
          resolve(line);
          return;
        }
      }
    };

    const onStderr = (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Worker exited early (code=${code}, signal=${signal}) before "${prefix}". stdout="${stdoutBuf}" stderr="${stderrBuf}"`,
        ),
      );
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = 15_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      cleanup();
      child.kill();
      reject(
        new Error(
          `Worker timed out after ${timeoutMs}ms. stdout="${stdout}" stderr="${stderr}"`,
        ),
      );
    }, timeoutMs);

    const onStdout = (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    };
    const onStderr = (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    };
    const onClose = (code: number | null) => {
      cleanup();
      resolve({ code, stdout, stderr });
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.off("close", onClose);
      child.off("error", onError);
    };

    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.once("close", onClose);
    child.once("error", onError);
  });
}

async function runBatchWorkers(
  storeDir: string,
  workers: number,
  count: number,
  options: string,
) {
  const children = Array.from({ length: workers }, (_, i) =>
    spawnWorker([
      "write-batch",
      storeDir,
      `worker-${String.fromCharCode(97 + i)}`,
      String(count),
      options,
    ]),
  );
  try {
    await Promise.all(
      children.map((child) => waitForStdoutLine(child, "READY:")),
    );
    const exits = children.map((child) => waitForExit(child));
    for (const child of children) child.stdin.end("GO\n");
    for (const exit of await Promise.all(exits)) {
      expect(exit.code, exit.stderr).toBe(0);
    }
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
  }
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(fullPath)));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

describe("store write lock", () => {
  let storeDir = "";

  beforeEach(async () => {
    vi.stubEnv("MEMOIR_LEGACY_LOCK", "1");
    storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-lock-test-"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (storeDir) {
      await fs.rm(storeDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 25,
      });
    }
  });

  it("exposes wait, stale, refresh and retry constants in one place", () => {
    expect(LOCK_FILE_NAME).toBe(".write.lock");
    expect(LOCK_RECOVERY_GUARD_NAME).toBe(".write.lock.recover");
    expect(LOCK_TIMEOUT_CODE).toBe("LOCK_TIMEOUT");
    expect(LOCK_DEFAULTS.waitTimeoutMs).toBe(5_000);
    expect(LOCK_DEFAULTS.staleThresholdMs).toBe(30_000);
    expect(LOCK_DEFAULTS.refreshIntervalMs).toBeGreaterThan(0);
    expect(LOCK_DEFAULTS.refreshIntervalMs).toBeLessThan(
      LOCK_DEFAULTS.staleThresholdMs,
    );
    expect(LOCK_DEFAULTS.retryIntervalMs).toBeGreaterThan(0);
    expect(LOCK_DEFAULTS.fsRetryAttempts).toBeGreaterThan(0);
    expect(LOCK_DEFAULTS.fsRetryDelayMs).toBeGreaterThan(0);
  });

  it("creates .write.lock with pid and ISO timestamp, closes the handle, returns callback value, and removes lock on settle", async () => {
    const lockPath = path.join(storeDir, LOCK_FILE_NAME);
    const beforeMs = Date.now();

    const value = await withWriteLock(storeDir, async () => {
      const raw = await fs.readFile(lockPath, "utf8");
      expect(raw.endsWith("\n")).toBe(true);
      expect(raw.includes("\r\n")).toBe(false);

      const parsed = JSON.parse(raw) as { pid: number; timestamp: string };
      expect(parsed.pid).toBe(process.pid);
      expect(parsed.timestamp).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
      const parsedMs = Date.parse(parsed.timestamp);
      expect(parsedMs).toBeGreaterThanOrEqual(beforeMs - 1_000);
      expect(parsedMs).toBeLessThanOrEqual(Date.now() + 1_000);
      return "saved-ok";
    });

    expect(value).toBe("saved-ok");
    expect(await pathExists(lockPath)).toBe(false);
  });

  it("releases the lock when the callback throws synchronously or rejects asynchronously", async () => {
    const lockPath = path.join(storeDir, LOCK_FILE_NAME);

    await expect(
      withWriteLock(storeDir, () => {
        throw new Error("sync failure");
      }),
    ).rejects.toThrow("sync failure");
    expect(await pathExists(lockPath)).toBe(false);

    await expect(
      withWriteLock(storeDir, async () => {
        await delay(10);
        throw new Error("async failure");
      }),
    ).rejects.toThrow("async failure");
    expect(await pathExists(lockPath)).toBe(false);

    const nextResult = await withWriteLock(storeDir, () => "recovered-cleanly");
    expect(nextResult).toBe("recovered-cleanly");
    expect(await pathExists(lockPath)).toBe(false);
  });

  it("only removes or refreshes .write.lock while still owned by this acquisition", async () => {
    const lockPath = path.join(storeDir, LOCK_FILE_NAME);
    const foreignPayload = `${JSON.stringify({
      pid: 999_999,
      timestamp: new Date().toISOString(),
      token: "foreign-owner-token",
    })}\n`;

    await expect(
      withWriteLock(
        storeDir,
        async (held) => {
          // Simulate another process having taken over the lock while this holder paused.
          await fs.writeFile(lockPath, foreignPayload, "utf8");
          await expect(held.assertHeld()).rejects.toMatchObject({
            code: "LOCK_LOST",
          });
        },
        { staleThresholdMs: 500, refreshIntervalMs: 25 },
      ),
    ).rejects.toMatchObject({ code: "LOCK_LOST" });

    // Neither refresh nor release should have overwritten or deleted the foreign lock.
    expect(await pathExists(lockPath)).toBe(true);
    const remaining = await fs.readFile(lockPath, "utf8");
    expect(remaining).toBe(foreignPayload);
  });

  it("releases an acquisition that finishes after the wait deadline", async () => {
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === path.join(storeDir, LOCK_FILE_NAME) && args[1] === "wx") {
        elapsed = 101;
      }
      return handle;
    });
    const callback = vi.fn();
    await expect(
      withWriteLock(storeDir, callback, { waitTimeoutMs: 100 }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    expect(callback).not.toHaveBeenCalled();
    expect(await fs.readdir(storeDir)).toEqual([]);
  });

  it("retries until the wait limit then throws LOCK_TIMEOUT without running callback while another process holds the lock", async () => {
    const child = spawnWorker(["hold", storeDir, JSON.stringify({})]);
    try {
      const lockedLine = await waitForStdoutLine(child, "LOCKED:");
      const holderPid = Number(lockedLine.split(":")[1]);
      expect(holderPid).toBeGreaterThan(0);

      let callbackRan = false;
      let caughtError: unknown;
      try {
        await withWriteLock(
          storeDir,
          () => {
            callbackRan = true;
          },
          { waitTimeoutMs: 200, retryIntervalMs: 15, staleThresholdMs: 5_000 },
        );
      } catch (err) {
        caughtError = err;
      }

      expect(callbackRan).toBe(false);
      expect(caughtError).toBeInstanceOf(LockTimeoutError);
      expect((caughtError as LockTimeoutError).code).toBe("LOCK_TIMEOUT");
      expect((caughtError as Error).message).not.toContain(storeDir);

      // Child's lock must still be untouched.
      const lockContent = JSON.parse(
        await fs.readFile(path.join(storeDir, LOCK_FILE_NAME), "utf8"),
      ) as { pid: number };
      expect(lockContent.pid).toBe(holderPid);

      child.stdin.end();
      const exit = await waitForExit(child);
      expect(exit.code).toBe(0);
      expect(await pathExists(path.join(storeDir, LOCK_FILE_NAME))).toBe(false);

      // Now acquisition succeeds immediately.
      const afterRelease = await withWriteLock(storeDir, () => "acquired");
      expect(afterRelease).toBe("acquired");
    } finally {
      if (child.exitCode === null) {
        child.kill();
      }
    }
  });

  it("decides staleness by age alone: recovers unrefreshed lock even with a live pid, and does not recover a fresh lock with a dead pid", async () => {
    const lockPath = path.join(storeDir, LOCK_FILE_NAME);

    // 1. Stale timestamp with our OWN live PID must still be recovered (PID is informational only).
    const staleLivePidLock = `${JSON.stringify({
      pid: process.pid,
      timestamp: new Date(Date.now() - 5_000).toISOString(),
      token: "stale-live-pid",
    })}\n`;
    await fs.writeFile(lockPath, staleLivePidLock, "utf8");

    const recovered = await withWriteLock(
      storeDir,
      async () => {
        const current = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
          token: string;
        };
        expect(current.token).not.toBe("stale-live-pid");
        return "recovered-live-pid";
      },
      { staleThresholdMs: 150, waitTimeoutMs: 1_000, retryIntervalMs: 15 },
    );
    expect(recovered).toBe("recovered-live-pid");
    expect(await pathExists(lockPath)).toBe(false);

    // 2. Fresh timestamp with a non-existent PID must NOT be recovered until age exceeds staleThresholdMs.
    const freshDeadPidLock = `${JSON.stringify({
      pid: 999_999_999,
      timestamp: new Date().toISOString(),
      token: "fresh-dead-pid",
    })}\n`;
    await fs.writeFile(lockPath, freshDeadPidLock, "utf8");

    await expect(
      withWriteLock(storeDir, () => "should-not-run", {
        staleThresholdMs: 2_000,
        waitTimeoutMs: 100,
        retryIntervalMs: 15,
      }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });

    // 3. Once an unrefreshed lock ages past staleThresholdMs, it is recovered.
    await fs.writeFile(
      lockPath,
      `${JSON.stringify({
        pid: 999_999_999,
        timestamp: new Date().toISOString(),
        token: "aging-unrefreshed-lock",
      })}\n`,
      "utf8",
    );
    const agedRecovery = await withWriteLock(
      storeDir,
      () => "recovered-after-aging",
      { staleThresholdMs: 150, waitTimeoutMs: 3_000, retryIntervalMs: 15 },
    );
    expect(agedRecovery).toBe("recovered-after-aging");
    expect(await pathExists(lockPath)).toBe(false);
    expect(
      await pathExists(path.join(storeDir, LOCK_RECOVERY_GUARD_NAME)),
    ).toBe(false);

    // 4. Empty or corrupt lock file older than staleThresholdMs (by mtime) is recovered.
    await fs.writeFile(lockPath, "", "utf8");
    const oldDate = new Date(Date.now() - 10_000);
    await fs.utimes(lockPath, oldDate, oldDate);

    const emptyRecovery = await withWriteLock(
      storeDir,
      () => "recovered-empty",
      { staleThresholdMs: 150, waitTimeoutMs: 1_000, retryIntervalMs: 15 },
    );
    expect(emptyRecovery).toBe("recovered-empty");
    expect(await pathExists(lockPath)).toBe(false);
  });

  it("serializes two waiters racing for one stale lock without overlap or removing each other's fresh lock", async () => {
    const lockPath = path.join(storeDir, LOCK_FILE_NAME);
    const guardPath = path.join(storeDir, LOCK_RECOVERY_GUARD_NAME);
    const stalePayload = `${JSON.stringify({
      pid: 424242,
      timestamp: new Date(Date.now() - 10_000).toISOString(),
      token: "stale-lock-for-race",
    })}\n`;

    // Part A: two concurrent waiters in-process.
    await fs.writeFile(lockPath, stalePayload, "utf8");
    let activeCount = 0;
    let maxConcurrent = 0;
    let tokensIntact = 0;

    const runInProcessContender = () =>
      withWriteLock(
        storeDir,
        async () => {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          const before = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
            token: string;
          };
          await delay(80);
          const after = JSON.parse(await fs.readFile(lockPath, "utf8")) as {
            token: string;
          };
          if (before.token === after.token) {
            tokensIntact += 1;
          }
          activeCount -= 1;
        },
        {
          staleThresholdMs: 500,
          refreshIntervalMs: 100,
          waitTimeoutMs: 3_000,
          retryIntervalMs: 10,
        },
      );

    await Promise.all([runInProcessContender(), runInProcessContender()]);
    expect(maxConcurrent).toBe(1);
    expect(tokensIntact).toBe(2);
    expect(await pathExists(lockPath)).toBe(false);
    expect(await pathExists(guardPath)).toBe(false);

    // Part B: two separate OS processes racing simultaneously for one stale lock.
    await fs.writeFile(lockPath, stalePayload, "utf8");
    const raceOpts = JSON.stringify({
      staleThresholdMs: 2_000,
      refreshIntervalMs: 100,
      waitTimeoutMs: 5_000,
      retryIntervalMs: 10,
    });

    const childA = spawnWorker(["race", storeDir, "120", raceOpts]);
    const childB = spawnWorker(["race", storeDir, "120", raceOpts]);
    try {
      await Promise.all([
        waitForStdoutLine(childA, "READY:"),
        waitForStdoutLine(childB, "READY:"),
      ]);

      // Attach exit listeners before triggering both processes simultaneously.
      const exitPromiseA = waitForExit(childA);
      const exitPromiseB = waitForExit(childB);
      childA.stdin.write("GO\n");
      childB.stdin.write("GO\n");
      childA.stdin.end();
      childB.stdin.end();

      const [exitA, exitB] = await Promise.all([exitPromiseA, exitPromiseB]);
      expect(exitA.code).toBe(0);
      expect(exitB.code).toBe(0);

      const parseResult = (stdout: string) => {
        const line = stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT:"));
        if (!line) {
          throw new Error(`Missing RESULT line in worker output: ${stdout}`);
        }
        return JSON.parse(line.slice("RESULT:".length)) as {
          pid: number;
          startedAt: number;
          finishedAt: number;
          lockIntact: boolean;
        };
      };

      const resA = parseResult(exitA.stdout);
      const resB = parseResult(exitB.stdout);
      expect(resA.pid).not.toBe(resB.pid);
      expect(resA.lockIntact).toBe(true);
      expect(resB.lockIntact).toBe(true);

      const ordered = [resA, resB].sort((a, b) => a.startedAt - b.startedAt);
      expect(ordered[0].finishedAt).toBeLessThanOrEqual(ordered[1].startedAt);
      expect(await pathExists(lockPath)).toBe(false);
      expect(await pathExists(guardPath)).toBe(false);
    } finally {
      if (childA.exitCode === null) childA.kill();
      if (childB.exitCode === null) childB.kill();
    }
  });

  it("recovers a stale recovery guard file and respects a fresh guard file", async () => {
    const lockPath = path.join(storeDir, LOCK_FILE_NAME);
    const guardPath = path.join(storeDir, LOCK_RECOVERY_GUARD_NAME);
    const staleLock = `${JSON.stringify({
      pid: 11111,
      timestamp: new Date(Date.now() - 10_000).toISOString(),
      token: "stale-lock",
    })}\n`;

    // Fresh guard blocks takeover until guard expires or is removed.
    const guardName = (stamp: number) =>
      `.write.lock.guard.${stamp}.00000000-0000-0000-0000-000000000001`;
    const freshGuard = guardName(Date.now());
    await fs.writeFile(lockPath, staleLock, "utf8");
    await fs.mkdir(path.join(guardPath, freshGuard), { recursive: true });

    await expect(
      withWriteLock(storeDir, () => "should-not-run", {
        staleThresholdMs: 1_000,
        waitTimeoutMs: 120,
        retryIntervalMs: 15,
      }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    expect(await fs.readdir(guardPath)).toEqual([freshGuard]);
    expect(await fs.readFile(lockPath, "utf8")).toBe(staleLock);

    // Stale guard is itself recovered so takeover proceeds cleanly.
    await fs.rmdir(path.join(guardPath, freshGuard));
    await fs.mkdir(path.join(guardPath, guardName(Date.now() - 10_000)));

    const result = await withWriteLock(storeDir, () => "recovered-past-guard", {
      staleThresholdMs: 200,
      waitTimeoutMs: 1_000,
      retryIntervalMs: 15,
    });
    expect(result).toBe("recovered-past-guard");
    expect(await pathExists(lockPath)).toBe(false);
    expect(await pathExists(guardPath)).toBe(false);
  });

  it("fails immediately without creating a missing store directory", async () => {
    const missingDir = path.join(storeDir, "does-not-exist");
    const started = performance.now();

    await expect(
      withWriteLock(missingDir, () => "never", { waitTimeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: "ENOENT" });

    expect(performance.now() - started).toBeLessThan(1_000);
    expect(await pathExists(missingDir)).toBe(false);
  });

  it("unrefs the refresh timer so it does not keep a Node process alive", async () => {
    const child = spawnWorker(["unref-check", storeDir]);
    try {
      const exit = await waitForExit(child, 5_000);
      expect(exit.code).toBe(0);
      // Lock file exists, confirming the callback started and armed the unref'd timer.
      expect(await pathExists(path.join(storeDir, LOCK_FILE_NAME))).toBe(true);
    } finally {
      if (child.exitCode === null) {
        child.kill();
      }
    }
  });

  it("serializes two separate Node processes each writing 20 synthetic files with 40 complete files and no .tmp files", async () => {
    const batchOptions = JSON.stringify({
      waitTimeoutMs: 10_000,
      staleThresholdMs: 30_000,
      refreshIntervalMs: 5_000,
      retryIntervalMs: 10,
    });

    await runBatchWorkers(storeDir, 2, 20, batchOptions);
    const allFiles = await listFilesRecursive(storeDir);
    const tmpFiles = allFiles.filter((f) => f.endsWith(".tmp"));
    expect(tmpFiles).toEqual([]);

    expect(await pathExists(path.join(storeDir, LOCK_FILE_NAME))).toBe(false);
    expect(
      await pathExists(path.join(storeDir, LOCK_RECOVERY_GUARD_NAME)),
    ).toBe(false);

    const projectDir = path.join(storeDir, "projects", "synthetic");
    const mdFiles = (await fs.readdir(projectDir))
      .filter((name) => name.endsWith(".md"))
      .sort();
    expect(mdFiles).toHaveLength(40);

    for (const workerId of ["worker-a", "worker-b"]) {
      for (let i = 1; i <= 20; i += 1) {
        const seq = String(i).padStart(2, "0");
        const fileName = `${workerId}-${seq}.md`;
        expect(mdFiles).toContain(fileName);
        const content = await fs.readFile(
          path.join(projectDir, fileName),
          "utf8",
        );
        expect(content.includes("\r\n")).toBe(false);
        expect(content).toContain(`id: ${workerId}-${seq}\n`);
        expect(content).toContain(
          `Synthetic note ${seq} written by ${workerId}`,
        );
        expect(content.endsWith("\n")).toBe(true);
      }
    }

    const counter = JSON.parse(
      await fs.readFile(path.join(projectDir, "counter.json"), "utf8"),
    ) as { count: number };
    expect(counter.count).toBe(40);
  });

  it("recovers a stalled process under several writers and fences its resumed callback", async () => {
    const options = JSON.stringify({
      waitTimeoutMs: 8_000,
      staleThresholdMs: 2_000,
      refreshIntervalMs: 60,
      retryIntervalMs: 5,
    });
    const stalled = spawnWorker(["stall", storeDir, options]);
    try {
      await waitForStdoutLine(stalled, "LOCKED:");
      await runBatchWorkers(storeDir, 5, 12, options);
      const exit = waitForExit(stalled);
      stalled.stdin.end();
      const result = await exit;
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("LOST");
      expect(await fs.readdir(storeDir)).toEqual(["projects"]);
      const project = path.join(storeDir, "projects", "synthetic");
      const files = await fs.readdir(project);
      expect(files.filter((file) => file.endsWith(".md"))).toHaveLength(60);
      expect(files.filter((file) => file.endsWith(".tmp"))).toEqual([]);
      expect(
        JSON.parse(
          await fs.readFile(path.join(project, "counter.json"), "utf8"),
        ),
      ).toEqual({ count: 60 });
    } finally {
      if (stalled.exitCode === null) stalled.kill();
    }
  }, 20_000);
});
