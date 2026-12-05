#!/usr/bin/env node
import { runInit } from "./init.js";
import { silenceSqliteExperimentalWarning } from "./warnings.js";

silenceSqliteExperimentalWarning();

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
      { createStoreGit },
      { rebuildIndex },
      { resolveStorePath },
      { withWriteLock },
      { assertStoreAvailable },
    ] = await Promise.all([
      import("../git/index.js"),
      import("../index/index.js"),
      import("../store/index.js"),
      import("../store/lock.js"),
      import("../tools/context.js"),
    ]);
    const store = resolveStorePath();
    await assertStoreAvailable(store);
    const git = createStoreGit({
      stderr: (line) => process.stderr.write(line),
    });
    const stats = await withWriteLock(store, async (lock) => {
      await lock.assertHeld();
      return rebuildIndex(store, {
        git,
        assertWriteLock: () => lock.assertHeld(),
      });
    });
    process.stdout.write(
      `Indexed ${stats.indexed} memories. Skipped ${stats.skipped}.\n`,
    );
  } else if (command === "init") {
    process.exitCode = await runInit(args.slice(1));
  } else if (command === "setup") {
    const { runSetup } = await import("./setup.js");
    process.exitCode = await runSetup(args.slice(1));
  } else if (command === "import") {
    const { runImportCommand } = await import("./import.js");
    process.exitCode = await runImportCommand(args.slice(1));
  } else if (command === "approve") {
    const { runApprove } = await import("./note-actions.js");
    process.exitCode = await runApprove(args.slice(1));
  } else if (command === "reject") {
    const { runReject } = await import("./note-actions.js");
    process.exitCode = await runReject(args.slice(1));
  } else if (command === "delete") {
    const { runDelete } = await import("./note-actions.js");
    process.exitCode = await runDelete(args.slice(1));
  } else if (command === "status") {
    const { runStatus } = await import("./status.js");
    process.exitCode = await runStatus(args.slice(1));
  } else if (command === "ui") {
    const { runUi } = await import("./ui.js");
    process.exitCode = await runUi(args.slice(1));
  } else {
    process.stderr.write(
      "Usage: memoir [serve|reindex|setup|init|import|approve|reject|delete|status|ui]\n",
    );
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
