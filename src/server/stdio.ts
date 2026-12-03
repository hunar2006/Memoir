import type { Readable, Writable } from "node:stream";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ToolContext, type ToolContextOptions } from "../tools/index.js";
import { createMemoirServer } from "./mcp-server.js";

export interface RunStdioServerOptions extends ToolContextOptions {
  readonly context?: ToolContext;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly registerSignals?: boolean;
}

export interface RunningStdioServer {
  readonly server: Server;
  readonly transport: StdioServerTransport;
  readonly context: ToolContext;
  readonly done: Promise<void>;
  close(): Promise<void>;
}

export async function runStdioServer(
  options: RunStdioServerOptions = {},
): Promise<RunningStdioServer> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const registerSignals = options.registerSignals ?? true;
  const context = options.context ?? new ToolContext(options);

  // Run P1-02 startup recovery/reconcile before accepting requests.
  await context.start();

  const server = createMemoirServer(context);
  const transport = new StdioServerTransport(stdin, stdout);

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let closing: Promise<void> | null = null;

  const onStdinEnd = () => {
    void close();
  };
  const onStdinClose = () => {
    void close();
  };
  const onSignal = () => {
    void close();
  };

  function cleanupListeners(): void {
    stdin.off("end", onStdinEnd);
    stdin.off("close", onStdinClose);
    if (registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  function close(): Promise<void> {
    if (closing !== null) {
      return closing;
    }
    closing = (async () => {
      cleanupListeners();
      try {
        await server.close();
      } catch {
        // Ignore transport close errors during shutdown.
      }
      context.close();
      resolveDone();
    })();
    return closing;
  }

  stdin.once("end", onStdinEnd);
  stdin.once("close", onStdinClose);
  if (registerSignals) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }

  await server.connect(transport);

  if (stdin.readableEnded || stdin.destroyed) {
    void close();
  }

  return {
    server,
    transport,
    context,
    done,
    close,
  };
}
