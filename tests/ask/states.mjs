// Browser checks use the production assets, auth and CSP. Only provider fetch
// is substituted. Never forward a question or read a user's provider settings.
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { createDemo } from "../../dist/ui/demo.js";
import { createAsk } from "../../dist/ui/ask/index.js";
import { startUiServer } from "../../dist/ui/server.js";
import { rebuildIndex } from "../../dist/index/index.js";

const mode = process.argv[2];
if (!["empty", "demo", "offline", "error", "stream", "settings"].includes(mode))
  throw new Error("Choose empty, demo, offline, error, settings or stream");

async function createEmpty() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-ask-empty-"));
  const store = path.join(root, "store");
  const cleanup = () =>
    fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  try {
    for (const name of ["projects", "review"])
      await fs.mkdir(path.join(store, name), { recursive: true });
    await rebuildIndex(store);
    return {
      store,
      configPath: path.join(root, "config", "ask.json"),
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function providerFetch() {
  if (mode !== "stream" && mode !== "settings")
    return new Response(null, { status: 503 });
  const encoder = new TextEncoder();
  let timeout;
  return new Response(
    new ReadableStream({
      start(controller) {
        function send(content) {
          const delta = { choices: [{ delta: { content } }] };
          controller.enqueue(
            encoder.encode("data: " + JSON.stringify(delta) + "\n\n"),
          );
        }
        send(
          'root = Screen("Lantern decisions", [first,more])\nfirst = DecisionTimeline("lantern")\n',
        );
        timeout = setTimeout(
          () => {
            send(
              'more = FollowUps(["Show the handoff for Lantern","What needs review?"])',
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
          mode === "settings" ? 0 : 18000,
        );
      },
      cancel() {
        clearTimeout(timeout);
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
const demo = mode === "empty" ? await createEmpty() : await createDemo();
try {
  const { store, configPath } = demo;
  if (mode === "error" || mode === "settings")
    await createAsk({ store, configPath, libraryPrompt: "" }).configure({
      provider: "openui",
    });
  const server = await startUiServer({
    store,
    askConfigPath: configPath,
    demo: true,
    providerFetch,
    idleMs: 180000,
  });
  console.log(server.url);
  process.once("SIGINT", () => server.close());
  process.once("SIGTERM", () => server.close());
  await server.closed;
} finally {
  await demo.cleanup();
}
