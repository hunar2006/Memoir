import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ToolContext } from "../tools/context.js";
import { createMemoirServer } from "./mcp-server.js";

export async function serve(storePath: string): Promise<void> {
  const context = new ToolContext(storePath);
  const server = createMemoirServer(context);
  const transport = new StdioServerTransport();
  let stopping = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const stop = () => {
    stopping = true;
    resolveDone();
  };

  server.onclose = stop;
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    // Checking every note takes seconds in a big store. Answer the app at once; tool
    // calls queue behind the check because the context runs one operation at a time.
    void context.run(() => context.start()).catch(() => {});
    if (!stopping) await server.connect(transport);
    if (process.stdin.readableEnded || process.stdin.destroyed) stop();
    await done;
  } finally {
    process.stdin.off("end", stop);
    process.stdin.off("close", stop);
    const closed = context.close();
    try {
      await server.close();
    } finally {
      await closed;
      process.stdin.destroy();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
}
