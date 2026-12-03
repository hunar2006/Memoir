#!/usr/bin/env node
import { rebuildIndex } from "../index/index.js";
import { serve } from "../server/stdio.js";
import { resolveStorePath } from "../store/index.js";
import { withWriteLock } from "../store/lock.js";
import { assertStoreAvailable } from "../tools/context.js";
import { errorCode, failureCode, storeUnavailable } from "../tools/errors.js";
import { runInit } from "./init.js";

const args = process.argv.slice(2);
const command = args[0] ?? "serve";

try {
  if (args.length <= 1 && command === "serve") {
    await serve(resolveStorePath());
  } else if (args.length === 1 && command === "reindex") {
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
  const code =
    errorCode(error) === "LOCK_TIMEOUT"
      ? "LOCK_TIMEOUT"
      : storeUnavailable(error)
        ? "STORE_UNAVAILABLE"
        : failureCode(error);
  process.stderr.write(`[memoir] ${code}\n`);
  process.exitCode = 1;
}
