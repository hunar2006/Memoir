import { resolveStorePath } from "../store/index.js";
import { assertStoreAvailable } from "../tools/context.js";
import { createDemo } from "../ui/demo.js";
import { DEFAULT_LAUNCH, openPage, type LaunchDeps } from "../ui/launch.js";
import { openReadableIndex } from "./context.js";
import { startUiServer, type UiServer } from "../ui/server.js";

/** `memoir ui [--demo] [--no-open]`: serves the page until Ctrl+C or 15 idle minutes. */
export async function runUi(
  args: readonly string[],
  out: (text: string) => void = (t) => process.stdout.write(t),
  err: (text: string) => void = (t) => process.stderr.write(t),
  launch: LaunchDeps = DEFAULT_LAUNCH,
): Promise<number> {
  if (args.some((arg) => arg !== "--no-open" && arg !== "--demo")) {
    err("[memoir] INVALID_INPUT: usage: memoir ui [--demo] [--no-open]\n");
    return 1;
  }

  const demo = args.includes("--demo") ? await createDemo() : null;
  let demoCleanupStarted = false;
  const cleanupDemo = async (): Promise<void> => {
    if (demo === null || demoCleanupStarted) return;
    demoCleanupStarted = true;
    await demo.cleanup();
  };

  let server: UiServer | undefined;
  try {
    const store = demo?.store ?? resolveStorePath();
    await assertStoreAvailable(store);
    // A fresh store, or one upgraded to a new index schema, needs its index built first.
    await openReadableIndex(store)
      .then((index) => index.close())
      .catch(() =>
        err("[memoir] INDEX_FAILED: the page will offer a rebuild\n"),
      );
    const options = {
      store,
      ...(demo === null ? {} : { askConfigPath: demo.configPath, demo: true }),
    };
    server = await startUiServer(options);
    out(
      `Memoir is open at ${server.url}\nThe link works once. Press Ctrl+C to stop; Memoir also stops after 15 minutes without use.\n`,
    );
    if (demo !== null)
      out(
        "The demo uses a temporary fictional store. It is deleted when Memoir stops.\n",
      );
    if (!args.includes("--no-open")) {
      const opened = await openPage(server.url, launch);
      if (opened === "none")
        out("Could not open a browser. Open the link above yourself.\n");
    }
    const stop = (): void => server?.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await server.closed;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      await cleanupDemo();
    }
    out("Memoir ui stopped.\n");
    return 0;
  } catch (error) {
    if (server !== undefined) {
      server.close();
      await server.closed.catch(() => {});
    }
    await cleanupDemo().catch(() => {});
    throw error;
  }
}
