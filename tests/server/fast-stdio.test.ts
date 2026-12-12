import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  LATEST_PROTOCOL_VERSION as SDK_LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS as SDK_SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LATEST_PROTOCOL_VERSION,
  startFastStdio,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "../../src/server/fast-stdio.js";
import { createMemoirServer } from "../../src/server/mcp-server.js";
import { ToolContext } from "../../src/tools/context.js";
import { dispatchToolCall } from "../../src/tools/dispatch.js";
import { toolFailure } from "../../src/tools/errors.js";
import { isToolName } from "../../src/tools/schemas.js";

let store: string;
let savedClient: string | undefined;

beforeEach(async () => {
  savedClient = process.env.MEMOIR_CLIENT;
  process.env.MEMOIR_CLIENT = "claude-code";
  store = await fs.mkdtemp(path.join(os.tmpdir(), "memoir-fast-stdio-"));
  await fs.writeFile(
    path.join(store, "permissions.yaml"),
    'version: 1\ndefaults:\n  read: false\n  write: false\n  projects: []\nclients:\n  claude-code:\n    read: true\n    write: true\n    projects: ["*"]\n',
    "utf8",
  );
});

afterEach(async () => {
  if (savedClient === undefined) delete process.env.MEMOIR_CLIENT;
  else process.env.MEMOIR_CLIENT = savedClient;
  await fs.rm(store, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

// This corpus checks exact wire parity. A fixed delay between requests lets a
// later ping overtake a database read on a busy machine. Synchronize on replies
// here. The separate gated save test exercises concurrent requests.
async function sendCorpus(
  stdin: PassThrough,
  lines: readonly string[],
  read: () => string,
) {
  for (const line of lines) {
    stdin.write(`${line}\n`);
    let id;
    try {
      id = JSON.parse(line).id;
    } catch {
      continue;
    }
    if (id == null) continue;
    await vi.waitFor(
      () => {
        const replies = read().split("\n").slice(0, -1);
        expect(replies.some((reply) => JSON.parse(reply).id === id)).toBe(true);
      },
      { timeout: 4000, interval: 10 },
    );
  }
}

async function runCorpusOnSdk(lines: readonly string[]): Promise<{
  messages: unknown[];
  stderr: string;
}> {
  const ctx = new ToolContext(store);
  await ctx.start();
  const server = createMemoirServer(ctx);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let outBuf = "";
  stdout.on("data", (d: Buffer) => {
    outBuf += d.toString("utf8");
  });
  let errBuf = "";
  server.onerror = () => {
    errBuf += "[memoir] PROTOCOL_ERROR\n";
  };

  const transport = new StdioServerTransport(stdin, stdout);
  await server.connect(transport);
  await sendCorpus(stdin, lines, () => outBuf);
  stdin.end();
  await server.close();
  await ctx.close();

  const messages = outBuf
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as unknown);
  return { messages, stderr: errBuf };
}

async function runCorpusOnFastShim(lines: readonly string[]): Promise<{
  messages: unknown[];
  stderr: string;
}> {
  const ctx = new ToolContext(store);
  await ctx.start();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let outBuf = "";
  let errBuf = "";
  stdout.on("data", (d: Buffer) => {
    outBuf += d.toString("utf8");
  });
  stderr.on("data", (d: Buffer) => {
    errBuf += d.toString("utf8");
  });

  const handle = startFastStdio({
    stdin,
    stdout,
    stderr,
    onToolCall: (name, args) =>
      isToolName(name)
        ? dispatchToolCall(ctx, name, args)
        : toolFailure("INVALID_INPUT"),
    createSdkServer: async () => createMemoirServer(ctx),
  });

  await sendCorpus(stdin, lines, () => outBuf);
  stdin.end();
  await handle.done;
  await ctx.close();

  const messages = outBuf
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as unknown);
  return { messages, stderr: errBuf };
}

describe("Fast zero-dep MCP stdio shim (D-91)", () => {
  it("matches pinned SDK SUPPORTED_PROTOCOL_VERSIONS exactly", () => {
    expect([...SUPPORTED_PROTOCOL_VERSIONS]).toEqual([
      ...SDK_SUPPORTED_PROTOCOL_VERSIONS,
    ]);
    expect(LATEST_PROTOCOL_VERSION).toBe(SDK_LATEST_PROTOCOL_VERSION);
  });

  it("matches pinned SDK wire output across initialize, ping, tools/list, tools/call (__proto__), errors and lazy SDK replay", async () => {
    const corpus = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "diff-test", version: "1.0.0" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      // Raw JSON with __proto__ key: must NOT be stripped before Ajv rejects it!
      '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_memories","arguments":{"__proto__":{"polluted":true}}}}',
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "list_memories", arguments: {} },
      }),
      // Malformed JSON and id: null -> PROTOCOL_ERROR on stderr, no reply.
      "{not-json",
      JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }),
      // Unknown method -> one-way lazy replay into real MCP SDK (-32601).
      JSON.stringify({ jsonrpc: "2.0", id: 6, method: "resources/list" }),
      // Follow-up request after SDK replay engaged.
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
    ];

    const sdk = await runCorpusOnSdk(corpus);
    const shim = await runCorpusOnFastShim(corpus);

    expect(shim.messages).toEqual(sdk.messages);
    expect(shim.stderr).toContain("[memoir] PROTOCOL_ERROR");
    expect(sdk.stderr).toContain("[memoir] PROTOCOL_ERROR");
  }, 20_000);

  it("answers ping concurrently mid-save, preserves split multibyte UTF-8, honors notifications/cancelled, and waits on EOF", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const received: Record<string, unknown>[] = [];
    let outBuf = "";
    stdout.on("data", (d: Buffer) => {
      outBuf += d.toString("utf8");
      const parts = outBuf.split("\n");
      outBuf = parts.pop() ?? "";
      for (const p of parts) {
        if (p) received.push(JSON.parse(p) as Record<string, unknown>);
      }
    });

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let slowCompleted = false;
    let seenText = "";

    const handle = startFastStdio({
      stdin,
      stdout,
      stderr,
      onToolCall: async (name, args) => {
        if (name === "slow_save") {
          await slowGate;
          slowCompleted = true;
          return { content: [{ type: "text", text: "done" }] };
        }
        if (name === "cancel_me") {
          await new Promise((r) => setTimeout(r, 80));
          return { content: [{ type: "text", text: "should-suppress" }] };
        }
        seenText = String((args as { text?: string })?.text ?? "");
        return { content: [{ type: "text", text: seenText }] };
      },
    });

    // 1. Start slow tool call, then immediately send ping -> ping replies first!
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "slow_save", arguments: {} } })}\n`,
    );
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })}\n`,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(received.map((m) => m.id)).toEqual([11]);

    // 2. Send a cancelled request -> no reply emitted for id 12.
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "cancel_me", arguments: {} } })}\n`,
    );
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 12 } })}\n`,
    );

    // 3. Split a multibyte UTF-8 payload byte-by-byte across chunks.
    const utf8Line = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "echo", arguments: { text: "日本語 🚀 café" } } })}\n`,
      "utf8",
    );
    for (let i = 0; i < utf8Line.length; i += 2) {
      stdin.write(utf8Line.subarray(i, Math.min(i + 2, utf8Line.length)));
    }

    // 4. Close stdin while slow_save (id 10) is STILL in flight -> done must wait!
    stdin.end();
    await new Promise((r) => setTimeout(r, 120));
    expect(slowCompleted).toBe(false);

    releaseSlow();
    await handle.done;

    expect(slowCompleted).toBe(true);
    expect(seenText).toBe("日本語 🚀 café");
    // id 12 was cancelled and must not appear in replies; ids 11, 13, 10 do.
    expect(received.some((m) => m.id === 12)).toBe(false);
    expect(
      received.map((m) => m.id).sort((a, b) => Number(a) - Number(b)),
    ).toEqual([10, 11, 13]);
  });
});
