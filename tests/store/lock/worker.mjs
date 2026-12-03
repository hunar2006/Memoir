import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LOCK_FILE_NAME, withWriteLock } from "../../../src/store/lock.ts";
import { writeFileAtomically } from "./atomic-write.mjs";

function waitForStdinClose() {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
}

function waitForStdinLine() {
  return new Promise((resolve) => {
    let buffer = "";
    process.stdin.setEncoding("utf8");
    const onData = (chunk) => {
      buffer += chunk;
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex !== -1) {
        process.stdin.off("data", onData);
        process.stdin.pause();
        resolve(buffer.slice(0, newlineIndex).trim());
      }
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", () => {
      process.stdin.off("data", onData);
      resolve(buffer.trim());
    });
  });
}

async function runHold(storeDir, options) {
  await withWriteLock(
    storeDir,
    async () => {
      process.stdout.write(`LOCKED:${process.pid}\n`);
      await waitForStdinClose();
    },
    options,
  );
  process.stdout.write("RELEASED\n");
}

async function afterBarrier() {
  process.stdout.write(`READY:${process.pid}\n`);
  if ((await waitForStdinLine()) !== "GO") throw new Error("Missing GO");
}

async function withMarker(storeDir, callback) {
  const marker = path.join(storeDir, "active-callback.marker");
  const handle = await fs.open(marker, "wx");
  try {
    await handle.close();
    return await callback();
  } finally {
    await fs.unlink(marker);
  }
}

async function runWriteBatch(storeDir, workerId, count, options) {
  await afterBarrier();
  const projectDir = path.join(storeDir, "projects", "synthetic");
  const counterPath = path.join(projectDir, "counter.json");

  for (let i = 0; i < count; i += 1) {
    const seq = String(i + 1).padStart(2, "0");
    const noteId = `${workerId}-${seq}`;
    const notePath = path.join(projectDir, `${noteId}.md`);

    await withWriteLock(
      storeDir,
      () =>
        withMarker(storeDir, async () => {
          await delay(3);
          const noteBody = [
            "---",
            `id: ${noteId}`,
            "project: synthetic",
            `writer: ${workerId}`,
            "status: active",
            "---",
            `Synthetic note ${seq} written by ${workerId} (pid ${process.pid}).`,
            "",
          ].join("\n");

          await writeFileAtomically(notePath, noteBody);

          let current = 0;
          try {
            const raw = await fs.readFile(counterPath, "utf8");
            current = JSON.parse(raw).count;
          } catch (err) {
            if (!(
              typeof err === "object" &&
              err !== null &&
              "code" in err &&
              err.code === "ENOENT"
            )) {
              throw err;
            }
          }
          await writeFileAtomically(
            counterPath,
            `${JSON.stringify({ count: current + 1 })}\n`,
          );
        }),
      options,
    );
  }

  process.stdout.write(`DONE:${workerId}:${count}\n`);
}

async function runRace(storeDir, holdMs, options) {
  await afterBarrier();

  const lockPath = path.join(storeDir, LOCK_FILE_NAME);
  const result = await withWriteLock(
    storeDir,
    () =>
      withMarker(storeDir, async () => {
        const startedAt = Date.now();
        const before = JSON.parse(await fs.readFile(lockPath, "utf8"));
        await delay(holdMs);
        const after = JSON.parse(await fs.readFile(lockPath, "utf8"));
        const finishedAt = Date.now();
        return {
          pid: process.pid,
          startedAt,
          finishedAt,
          lockIntact:
            before.pid === process.pid &&
            after.pid === process.pid &&
            typeof before.token === "string" &&
            before.token === after.token,
        };
      }),
    options,
  );

  process.stdout.write(`RESULT:${JSON.stringify(result)}\n`);
}

async function runStalled(storeDir, options) {
  const schedule = globalThis.setInterval;
  // Model a stopped heartbeat while keeping stdin available to resume the callback.
  globalThis.setInterval = (fn) => schedule(fn, 60_000);
  try {
    await runHold(storeDir, options);
    throw new Error("Stalled owner reported success after takeover.");
  } catch (error) {
    if (error.code !== "LOCK_LOST") throw error;
    process.stdout.write("LOST\n");
  } finally {
    globalThis.setInterval = schedule;
  }
}

async function runUnrefCheck(storeDir) {
  // Callback never settles; process should exit immediately because the refresh timer is unref'd.
  void withWriteLock(storeDir, () => new Promise(() => {}), {
    staleThresholdMs: 500,
    refreshIntervalMs: 50,
  });
}

async function main() {
  const [mode, storeDir, ...rest] = process.argv.slice(2);
  if (!mode || !storeDir) {
    throw new Error("Usage: worker.mjs <mode> <storeDir> [...args]");
  }

  if (mode === "hold") {
    const options = rest[0] ? JSON.parse(rest[0]) : {};
    await runHold(storeDir, options);
  } else if (mode === "stall") {
    await runStalled(storeDir, JSON.parse(rest[0]));
  } else if (mode === "write-batch") {
    const workerId = rest[0];
    const count = Number(rest[1]);
    const options = rest[2] ? JSON.parse(rest[2]) : {};
    await runWriteBatch(storeDir, workerId, count, options);
  } else if (mode === "race") {
    const holdMs = Number(rest[0]);
    const options = rest[1] ? JSON.parse(rest[1]) : {};
    await runRace(storeDir, holdMs, options);
  } else if (mode === "unref-check") {
    await runUnrefCheck(storeDir);
  } else {
    throw new Error(`Unknown worker mode: ${mode}`);
  }
}

await main();
