import fs from "node:fs/promises";
import { createStoreGit } from "../git/index.js";
import { indexFilePath, rebuildIndex } from "../index/index.js";
import { resolveStorePath } from "../store/index.js";
import { withWriteLock } from "../store/lock.js";
import { assertStoreAvailable } from "../tools/context.js";
import { DEFAULT_LAUNCH, openPage, type LaunchDeps } from "../ui/launch.js";
import { startUiServer } from "../ui/server.js";

/** `memoir ui [--no-open]`: serves the page until Ctrl+C or 15 idle minutes. */
export async function runUi(
  args: readonly string[],
  out: (text: string) => void = (t) => process.stdout.write(t),
  err: (text: string) => void = (t) => process.stderr.write(t),
  launch: LaunchDeps = DEFAULT_LAUNCH,
): Promise<number> {
  if (args.some((arg) => arg !== "--no-open")) {
    err("[memoir] INVALID_INPUT: usage: memoir ui [--no-open]\n");
    return 1;
  }
  const store = resolveStorePath();
  await assertStoreAvailable(store);
  // A fresh store has no index until a tool starts; build it so the page never asks for that.
  if (
    await fs.stat(indexFilePath(store)).then(
      () => false,
      () => true,
    )
  ) {
    const git = createStoreGit({ stderr: (line) => err(line) });
    await withWriteLock(store, async (lock) => {
      await lock.assertHeld();
      await rebuildIndex(store, {
        git,
        assertWriteLock: () => lock.assertHeld(),
      });
    }).catch(() =>
      err("[memoir] INDEX_FAILED: the page will offer a rebuild\n"),
    );
  }
  const server = await startUiServer({ store });
  out(
    `Memoir is open at ${server.url}\nThe link works once. Press Ctrl+C to stop; Memoir also stops after 15 minutes without use.\n`,
  );
  if (!args.includes("--no-open")) {
    const opened = await openPage(server.url, launch);
    if (opened === "none")
      out("Could not open a browser. Open the link above yourself.\n");
  }
  const stop = (): void => server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await server.closed;
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  out("Memoir ui stopped.\n");
  return 0;
}
