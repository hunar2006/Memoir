#!/usr/bin/env node
import { runInit } from "./init.js";

const args = process.argv.slice(2);
const command = args[0] ?? "serve";

try {
  if (args.length <= 1 && command === "serve") {
    const [{ serve }, { resolveStorePath }] = await Promise.all([
      import("../server/stdio.js"),
      import("../store/index.js"),
    ]);
    await serve(resolveStorePath());
  } else if (args.length === 1 && command === "reindex") {
    const [
      { rebuildIndex },
      { resolveStorePath },
      { withWriteLock },
      { assertStoreAvailable },
    ] = await Promise.all([
      import("../index/index.js"),
      import("../store/index.js"),
      import("../store/lock.js"),
      import("../tools/context.js"),
    ]);
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const stats = await withWriteLock(store, async (lock) => {
      await lock.assertHeld();
      return rebuildIndex(store, { logger: () => {} });
    });
    process.stdout.write(
      `Indexed ${stats.indexed} memories. Skipped ${stats.skipped}.\n`,
    );
  } else if (command === "init") {
    process.exitCode = await runInit(args.slice(1));
  } else {
    process.stderr.write("Usage: memoir [serve|reindex|init]\n");
    process.exitCode = 1;
  }
} catch (error) {
  const { errorCode, failureCode, storeUnavailable } =
    await import("../tools/errors.js");
  const code =
    errorCode(error) === "LOCK_TIMEOUT"
      ? "LOCK_TIMEOUT"
      : storeUnavailable(error)
        ? "STORE_UNAVAILABLE"
        : failureCode(error);
  process.stderr.write(`[memoir] ${code}\n`);
  process.exitCode = 1;
}
