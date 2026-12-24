import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LOCK_FILE_NAME,
  LOCK_RECOVERY_GUARD_NAME,
  withWriteLock,
} from "../../../src/store/lock.js";

const options = {
  staleThresholdMs: 1_000,
  refreshIntervalMs: 100,
  retryIntervalMs: 5,
};
const NEXT = ".write.lock.next";
const RETIRED = ".write.lock.retired";

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, ready };
}

function controlledClock() {
  const started = Date.now();
  let elapsed = 0;
  let wallOffset = 0;
  vi.spyOn(Date, "now").mockImplementation(
    () => started + elapsed + wallOffset,
  );
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  return (ms: number, clockStep = 0) => {
    elapsed += ms;
    wallOffset += clockStep;
  };
}

function guardName(timestamp: number) {
  return `.write.lock.guard.${timestamp}.${randomUUID()}`;
}

function record(timestamp: number) {
  return `${JSON.stringify({
    pid: process.pid,
    timestamp: new Date(timestamp).toISOString(),
    token: "fixture-lock",
  })}\n`;
}

function denied(code: string) {
  return Object.assign(new Error("synthetic filesystem error"), { code });
}

describe("write lock interleavings", () => {
  let store: string;
  let lock: string;
  let guard: string;
  beforeEach(async () => {
    store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-lock-race-"));
    lock = path.join(store, LOCK_FILE_NAME);
    guard = path.join(store, LOCK_RECOVERY_GUARD_NAME);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await fs.rm(store, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 25,
    });
  });

  it("cannot retire a fresh guard after pausing on an older guard marker", async () => {
    const name = guardName(Date.now() - 5_000);
    const marker = path.join(guard, name);
    await fs.mkdir(marker, { recursive: true });
    await fs.writeFile(lock, record(Date.now() - 5_000));
    const firstPaused = gate();
    const resumeFirst = gate();
    const secondPaused = gate();
    const resumeSecond = gate();
    const checkedFreshGuard = gate();
    const rmdir = fs.rmdir;
    const open = fs.open;
    let first = true;
    vi.spyOn(fs, "rmdir").mockImplementation(async (...args) => {
      if (args[0] === marker && first) {
        first = false;
        firstPaused.open();
        await resumeFirst.ready;
      }
      try {
        return await rmdir(...args);
      } catch (error) {
        if (args[0] === guard) checkedFreshGuard.open();
        throw error;
      }
    });
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (args[0] === lock && args[1] === "wx") {
        secondPaused.open();
        await resumeSecond.ready;
      }
      return open(...args);
    });

    const firstCallback = vi.fn(() => "first");
    const a = withWriteLock(store, firstCallback, options);
    await firstPaused.ready;
    const secondEntered = gate();
    const secondDone = gate();
    const b = withWriteLock(
      store,
      async () => {
        secondEntered.open();
        await secondDone.ready;
      },
      options,
    );
    try {
      await secondPaused.ready;
      const [fresh] = await fs.readdir(guard);
      expect(fresh).not.toBe(name);
      resumeFirst.open();
      await checkedFreshGuard.ready;
      expect(await fs.readdir(guard)).toEqual([fresh]);
      expect(firstCallback).not.toHaveBeenCalled();
      resumeSecond.open();
      await secondEntered.ready;
      expect(firstCallback).not.toHaveBeenCalled();
    } finally {
      resumeFirst.open();
      resumeSecond.open();
      secondDone.open();
      await b;
      expect(await a).toBe("first");
    }
    expect(await fs.readdir(store)).toEqual([]);
  });

  it("rechecks a stale observation under the guard after a heartbeat publishes", async () => {
    await fs.writeFile(lock, record(Date.now() - 5_000));
    const observed = gate();
    const resume = gate();
    const readFile = fs.readFile;
    const staleRead = vi
      .spyOn(fs, "readFile")
      .mockImplementationOnce(async () => {
        const snapshot = await readFile(lock, "utf8");
        observed.open();
        await resume.ready;
        return snapshot;
      });
    const callback = vi.fn();
    const waiter = withWriteLock(store, callback, {
      ...options,
      // Well under staleThresholdMs: nothing refreshes the fresh lock, so it goes stale too.
      waitTimeoutMs: 300,
    });
    const rejected = expect(waiter).rejects.toMatchObject({
      code: "LOCK_TIMEOUT",
    });
    await observed.ready;
    const fresh = record(Date.now());
    const publication = path.join(store, "simulated-heartbeat");
    await fs.writeFile(publication, fresh);
    await fs.rename(publication, lock);
    resume.open();
    await rejected;
    expect(
      staleRead.mock.calls.filter(([file]) => file === lock).length,
    ).toBeGreaterThan(1);
    expect(callback).not.toHaveBeenCalled();
    expect(await readFile(lock, "utf8")).toBe(fresh);
  });

  it("does not start stale recovery after a delayed inspection spends the wait budget", async () => {
    const advance = controlledClock();
    const stale = record(Date.now() - 5_000);
    await fs.writeFile(lock, stale);
    const readFile = fs.readFile;
    vi.spyOn(fs, "readFile").mockImplementationOnce(async () => {
      const snapshot = await readFile(lock, "utf8");
      advance(51);
      return snapshot;
    });
    const rename = vi.spyOn(fs, "rename");
    const callback = vi.fn();
    await expect(
      withWriteLock(store, callback, { ...options, waitTimeoutMs: 50 }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    expect(rename).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(await readFile(lock, "utf8")).toBe(stale);
    expect(await fs.readdir(store)).toEqual([LOCK_FILE_NAME]);
  });

  it.each(["release", "heartbeat"])(
    "fences a paused %s rename after recovery and preserves the successor lock",
    async (operation) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const advance = controlledClock();
      const paused = gate();
      const resume = gate();
      const entered = gate();
      const finish = gate();
      const rename = fs.rename;
      let armed = true;
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        const target =
          operation === "release"
            ? path.basename(String(to))
            : path.basename(String(from));
        if (armed && target === (operation === "release" ? RETIRED : NEXT)) {
          armed = false;
          paused.open();
          await resume.ready;
        }
        return rename(from, to);
      });
      const old = withWriteLock(
        store,
        async () => {
          entered.open();
          if (operation === "heartbeat") await finish.ready;
        },
        options,
      );
      const lost = expect(old).rejects.toMatchObject({ code: "LOCK_LOST" });
      await entered.ready;
      if (operation === "heartbeat") {
        advance(100);
        await vi.advanceTimersByTimeAsync(100);
      }
      await paused.ready;
      advance(1_001);
      try {
        await withWriteLock(
          store,
          async (held) => {
            const before = await fs.readFile(lock, "utf8");
            resume.open();
            finish.open();
            await lost;
            await held.assertHeld();
            expect(await fs.readFile(lock, "utf8")).toBe(before);
          },
          options,
        );
      } finally {
        resume.open();
        finish.open();
        await lost;
      }
      expect(await fs.readdir(store)).toEqual([]);
    },
  );

  it("publishes complete heartbeats and keeps a slow callback exclusive past the stale threshold", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const advance = controlledClock();
    const entered = gate();
    const done = gate();
    const writes = fs.writeFile;
    const removes = fs.rmdir;
    let staged = gate();
    let publish = gate();
    let published = gate();
    const writeSpy = vi
      .spyOn(fs, "writeFile")
      .mockImplementation(async (...args) => {
        if (path.basename(String(args[0])) !== NEXT) return writes(...args);
        // Make the private file temporarily unparsable before completing the write.
        const text = String(args[1]);
        const halfway = Math.floor(text.length / 2);
        await writes(args[0], text.slice(0, halfway), args[2]);
        staged.open();
        await publish.ready;
        await fs.appendFile(args[0], text.slice(halfway));
      });
    vi.spyOn(fs, "rmdir").mockImplementation(async (...args) => {
      const result = await removes(...args);
      if (args[0] === guard) published.open();
      return result;
    });

    const events: string[] = [];
    const owner = withWriteLock(
      store,
      async () => {
        events.push("owner:start");
        entered.open();
        await done.ready;
        events.push("owner:end");
        return "owner-done";
      },
      options,
    );
    await entered.ready;
    let current = await fs.readFile(lock, "utf8");
    let pending: Promise<unknown> | undefined;
    try {
      const contender = vi.fn(() => {
        events.push("waiter");
      });
      pending = withWriteLock(store, contender, options);
      const short = vi.fn();
      const timedOut = expect(
        withWriteLock(store, short, {
          ...options,
          waitTimeoutMs: 750,
        }),
      ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
      for (let i = 0; i < 12; i += 1) {
        staged = gate();
        publish = gate();
        published = gate();
        advance(100);
        let isStaged = false;
        void staged.ready.then(() => {
          isStaged = true;
        });
        // A tick that lands while the previous heartbeat is still cleaning up is skipped by design.
        while (!isStaged) await vi.advanceTimersByTimeAsync(100);
        expect(await fs.readFile(lock, "utf8")).toBe(current);
        publish.open();
        await published.ready;
        const refreshed = await fs.readFile(lock, "utf8");
        expect(Date.parse(JSON.parse(refreshed).timestamp)).toBeGreaterThan(
          Date.parse(JSON.parse(current).timestamp),
        );
        expect(JSON.parse(refreshed).token).toBe(JSON.parse(current).token);
        expect(contender).not.toHaveBeenCalled();
        current = refreshed;
      }
      await timedOut;
      expect(short).not.toHaveBeenCalled();
      expect(writeSpy).toHaveBeenCalledTimes(12);
    } finally {
      publish.open();
      done.open();
      expect(await owner).toBe("owner-done");
      await pending;
    }
    expect(events).toEqual(["owner:start", "owner:end", "waiter"]);
  });

  it.each(["", '{"pid":123,"timestamp":"2000-01-01T00:00:00.000Z"'])(
    "ages incomplete records using mtime (%j)",
    async (raw) => {
      await fs.writeFile(lock, raw);
      const callback = vi.fn();
      await expect(
        withWriteLock(store, callback, {
          ...options,
          waitTimeoutMs: 65,
        }),
      ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
      expect(callback).not.toHaveBeenCalled();
      expect(await fs.readFile(lock, "utf8")).toBe(raw);
      const old = new Date(Date.now() - 5_000);
      await fs.utimes(lock, old, old);
      await withWriteLock(store, callback, options);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(store)).toEqual([]);
    },
  );

  it("collects a crashed staging directory and an expired guard's private files", async () => {
    const name = guardName(Date.now() - 5_000);
    const stagedMarker = path.join(store, name, name);
    const publishedMarker = path.join(guard, guardName(Date.now() - 5_000));
    await fs.mkdir(stagedMarker, { recursive: true });
    await fs.mkdir(publishedMarker, { recursive: true });
    await fs.writeFile(path.join(publishedMarker, NEXT), "partial");
    await fs.writeFile(path.join(publishedMarker, RETIRED), "retired");
    expect(await withWriteLock(store, () => "saved", options)).toBe("saved");
    expect(await fs.readdir(store)).toEqual([]);
  });

  it.each(["stray entry", "legacy guard"])(
    "ages out a %s without removing it fresh",
    async (kind) => {
      const artifact =
        kind === "stray entry" ? path.join(guard, "stray") : guard;
      if (artifact !== guard) await fs.mkdir(guard);
      await fs.writeFile(artifact, "leftover");
      const callback = vi.fn(() => "saved");
      await expect(
        withWriteLock(store, callback, {
          ...options,
          waitTimeoutMs: 65,
        }),
      ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
      expect(callback).not.toHaveBeenCalled();
      expect(await fs.readFile(artifact, "utf8")).toBe("leftover");
      const stale = new Date(Date.now() - 5_000);
      await fs.utimes(artifact, stale, stale);
      expect(await withWriteLock(store, callback, options)).toBe("saved");
      expect(await fs.readdir(store)).toEqual([]);
    },
  );

  it("cleans an aged stray directory without removing a fresh guard marker", async () => {
    const stale = new Date(Date.now() - 5_000);
    const leftover = path.join(guard, "abandoned");
    await fs.mkdir(leftover, { recursive: true });
    await fs.writeFile(path.join(leftover, "stray"), "leftover");
    await fs.utimes(leftover, stale, stale);
    const fresh = guardName(Date.now());
    await fs.mkdir(path.join(guard, fresh));
    const callback = vi.fn();
    await expect(
      withWriteLock(store, callback, { ...options, waitTimeoutMs: 65 }),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    expect(callback).not.toHaveBeenCalled();
    expect(await fs.readdir(guard)).toEqual([fresh]);
  });

  it.each(["lock", "guard"])(
    "recovers an unchanged future-dated %s across wait deadlines",
    async (kind) => {
      const advance = controlledClock();
      const artifact =
        kind === "lock" ? lock : path.join(guard, guardName(Date.now()));
      if (kind === "lock") await fs.writeFile(lock, record(Date.now()));
      else await fs.mkdir(artifact, { recursive: true });
      advance(0, -60_000);
      const readFile = fs.readFile;
      const readdir = fs.readdir;
      let latestRead = 0;
      vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
        if (
          kind === "lock" &&
          args[0] === lock &&
          [2, 6].includes(++latestRead)
        )
          advance(100);
        return readFile(...args);
      });
      vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
        if (
          kind === "guard" &&
          args[0] === guard &&
          [2, 6].includes(++latestRead)
        )
          advance(100);
        return readdir(...args);
      });
      const callback = vi.fn(() => "recovered");
      await expect(
        withWriteLock(store, callback, { ...options, waitTimeoutMs: 100 }),
      ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
      expect(callback).not.toHaveBeenCalled();
      await fs.stat(artifact);
      advance(901);
      await expect(
        withWriteLock(store, callback, { ...options, waitTimeoutMs: 100 }),
      ).resolves.toBe("recovered");
      expect(await fs.readdir(store)).toEqual([]);
    },
  );

  it("resets monotonic age for a new heartbeat at the same future timestamp", async () => {
    const advance = controlledClock();
    const initial = record(Date.now());
    await fs.writeFile(lock, initial);
    advance(0, -60_000);
    const readFile = fs.readFile;
    let reads = 0;
    vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      if (args[0] === lock && [2, 4].includes(++reads)) advance(100);
      return readFile(...args);
    });
    const callback = vi.fn();
    const waitOptions = { ...options, waitTimeoutMs: 100 };
    await expect(
      withWriteLock(store, callback, waitOptions),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    advance(901);
    const refreshed = `${JSON.stringify({ ...JSON.parse(initial), revision: 1 })}\n`;
    const publication = path.join(store, "simulated-heartbeat");
    await fs.writeFile(publication, refreshed);
    await fs.rename(publication, lock);
    await expect(
      withWriteLock(store, callback, waitOptions),
    ).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
    expect(callback).not.toHaveBeenCalled();
    expect(await readFile(lock, "utf8")).toBe(refreshed);
  });

  it("retries if an abandoned stage is collected before publication", async () => {
    const rename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      expect(to).toBe(guard);
      await fs.rmdir(path.join(String(from), path.basename(String(from))));
      await fs.rmdir(from);
      return rename(from, to);
    });
    const callback = vi.fn(() => "saved");
    await expect(withWriteLock(store, callback, options)).resolves.toBe(
      "saved",
    );
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(store)).toEqual([]);
  });

  it.each([false, true])(
    "retries an expired exclusive create (past deadline: %s)",
    async (pastDeadline) => {
      const advance = controlledClock();
      const open = fs.open;
      const opens = vi
        .spyOn(fs, "open")
        .mockImplementationOnce(async (...args) => {
          advance(pastDeadline ? 1_501 : 1_001);
          return open(...args);
        });
      const callback = vi.fn(() => "saved");
      const attempt = withWriteLock(store, callback, {
        ...options,
        waitTimeoutMs: 1_500,
      });
      if (pastDeadline) {
        await expect(attempt).rejects.toMatchObject({ code: "LOCK_TIMEOUT" });
        expect(callback).not.toHaveBeenCalled();
      } else {
        await expect(attempt).resolves.toBe("saved");
        expect(opens).toHaveBeenCalledTimes(2);
        expect(callback).toHaveBeenCalledTimes(1);
      }
      expect(await fs.readdir(store)).toEqual([]);
    },
  );

  it.each(["EPERM", "EBUSY", "EACCES"])(
    "warns about persistent %s from guard cleanup after bounded retries",
    async (errorCode) => {
      const rmdir = fs.rmdir;
      const failure = denied(errorCode);
      const warning = vi
        .spyOn(process, "emitWarning")
        .mockImplementation(() => {});
      let attempts = 0;
      await expect(
        withWriteLock(
          store,
          () => {
            vi.spyOn(fs, "rmdir").mockImplementation(async (...args) => {
              if (path.dirname(String(args[0])) === guard) {
                attempts += 1;
                throw failure;
              }
              return rmdir(...args);
            });
            return "saved";
          },
          { ...options, fsRetryAttempts: 2, fsRetryDelayMs: 0 },
        ),
      ).resolves.toBe("saved");
      expect(attempts).toBe(3);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "Write lock guard cleanup failed after release.",
        { code: errorCode },
      );
      expect(await fs.readdir(store)).toEqual([LOCK_RECOVERY_GUARD_NAME]);
    },
  );

  it("preserves the callback error and reports a secondary cleanup failure", async () => {
    const primary = new Error("callback failed");
    const failure = denied("EACCES");
    const warning = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});
    const rename = fs.rename;
    await expect(
      withWriteLock(
        store,
        () => {
          vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
            if (path.basename(String(to)) === RETIRED) throw failure;
            return rename(from, to);
          });
          throw primary;
        },
        { ...options, fsRetryAttempts: 0 },
      ),
    ).rejects.toBe(primary);
    expect(warning).toHaveBeenCalledWith("Write lock cleanup also failed.", {
      code: "EACCES",
    });
    expect(await fs.readdir(store)).toEqual([LOCK_FILE_NAME]);
  });

  it.each([false, true])(
    "warns about an exhausted heartbeat and returns the callback result (recovery tick: %s)",
    async (recover) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const advance = controlledClock();
      const entered = gate();
      const exhausted = gate();
      const recovered = gate();
      const done = gate();
      let attempts = 0;
      const failure = denied("EACCES");
      const rename = fs.rename;
      const warning = vi
        .spyOn(process, "emitWarning")
        .mockImplementation((message) => {
          if (message === "Write lock heartbeat failed.") exhausted.open();
        });
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (path.basename(String(from)) === NEXT) {
          attempts += 1;
          if (attempts <= 3) throw failure;
          await rename(from, to);
          recovered.open();
          return;
        }
        return rename(from, to);
      });
      const owner = withWriteLock(
        store,
        async () => {
          entered.open();
          await done.ready;
          return "saved";
        },
        { ...options, fsRetryAttempts: 2, fsRetryDelayMs: 0 },
      );
      await entered.ready;
      try {
        await vi.advanceTimersByTimeAsync(100);
        await exhausted.ready;
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          "Write lock heartbeat failed.",
          { code: "EACCES" },
        );
        if (recover) {
          const before = await fs.readFile(lock, "utf8");
          // Let the failed heartbeat settle before running the next timer tick.
          await vi.advanceTimersByTimeAsync(0);
          advance(100);
          await vi.advanceTimersByTimeAsync(100);
          await recovered.ready;
          expect(await fs.readFile(lock, "utf8")).not.toBe(before);
        }
      } finally {
        done.open();
        await expect(owner).resolves.toBe("saved");
      }
      expect(attempts).toBe(recover ? 4 : 3);
      expect(await fs.readdir(store)).toEqual([]);
    },
  );

  it.each([false, true])(
    "checks ownership on settlement after expiry (taken over: %s)",
    async (takeover) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const advance = controlledClock();
      const warning = vi
        .spyOn(process, "emitWarning")
        .mockImplementation(() => {});
      const done = gate();
      const entered = gate();
      const owner = withWriteLock(
        store,
        async (held) => {
          entered.open();
          await done.ready;
          if (takeover)
            await expect(held.assertHeld()).rejects.toMatchObject({
              code: "LOCK_LOST",
            });
          else
            await expect(held.assertHeld()).rejects.toMatchObject({
              code: "WRITE_LOCK_LEASE_EXPIRED",
            });
          return "saved";
        },
        options,
      );
      const result = takeover
        ? expect(owner).rejects.toMatchObject({ code: "LOCK_LOST" })
        : expect(owner).resolves.toBe("saved");
      await entered.ready;
      advance(1_001);
      if (takeover) {
        await withWriteLock(
          store,
          async (held) => {
            done.open();
            await result;
            await held.assertHeld();
          },
          options,
        );
      } else {
        done.open();
        await result;
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          "Write lock lease expired before release.",
          { code: "WRITE_LOCK_LEASE_EXPIRED" },
        );
      }
      expect(await fs.readdir(store)).toEqual([]);
    },
  );

  it("cleans up a failed exclusive create before releasing its guard", async () => {
    const open = fs.open;
    const failure = denied("ENOSPC");
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "writeFile").mockRejectedValueOnce(failure);
      return handle;
    });
    const callback = vi.fn();
    await expect(withWriteLock(store, callback, options)).rejects.toBe(failure);
    expect(callback).not.toHaveBeenCalled();
    expect(await fs.readdir(store)).toEqual([]);
  });

  it("fences failed-create cleanup if the guard expired during initialization", async () => {
    const advance = controlledClock();
    const open = fs.open;
    const writing = gate();
    const fail = gate();
    const failure = denied("ENOSPC");
    vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        writing.open();
        await fail.ready;
        throw failure;
      });
      return handle;
    });
    const callback = vi.fn();
    const old = withWriteLock(store, callback, options);
    const failed = expect(old).rejects.toBe(failure);
    await writing.ready;
    // Release the open inode before Windows moves it. The delayed cleanup still
    // runs after the successor takes the pathname.
    const rename = fs.rename;
    const retiring = gate();
    const resume = gate();
    vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      retiring.open();
      await resume.ready;
      return rename(from, to);
    });
    fail.open();
    await retiring.ready;
    const stale = new Date(Date.now() - 5_000);
    await fs.utimes(lock, stale, stale);
    advance(1_001);
    try {
      await withWriteLock(
        store,
        async (held) => {
          resume.open();
          await failed;
          expect(callback).not.toHaveBeenCalled();
          await held.assertHeld();
        },
        options,
      );
    } finally {
      resume.open();
      await failed;
    }
    expect(await fs.readdir(store)).toEqual([]);
  });
});
