import type { Readable, Writable } from "node:stream";
import { TOOL_DEFINITIONS } from "../tools/definitions.js";
import { packageVersion } from "../version.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";

/**
 * Exact protocol versions supported by the pinned @modelcontextprotocol/sdk
 * (asserted in tests/server/fast-stdio.test.ts).
 */
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const JSONRPC_VERSION = "2.0";

const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

type JsonRpcId = string | number;

interface ParsedRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: unknown;
}

export interface FastStdioOptions {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly version?: string;
  readonly onToolCall: (
    name: string,
    args: unknown,
  ) => Promise<unknown> | unknown;
  /** Optional hook invoked immediately after writing the `initialize` response. */
  readonly onInitialize?: () => void;
  /**
   * Optional factory invoked lazily on the first unknown method to engage the
   * full @modelcontextprotocol/sdk Server one-way (D-91 / Fable Consultation #3).
   */
  readonly createSdkServer?: () => Promise<{
    connect(transport: unknown): Promise<void>;
    close(): Promise<void>;
  }>;
}

export interface FastStdioHandle {
  readonly done: Promise<void>;
  close(): void;
}

function isValidRequestId(id: unknown): id is JsonRpcId {
  return typeof id === "string" || typeof id === "number";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function negotiateProtocolVersion(requested: unknown): string {
  if (
    typeof requested === "string" &&
    (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return LATEST_PROTOCOL_VERSION;
}

/**
 * Zero-dependency MCP JSON-RPC 2.0 stdio shim (D-91).
 * Answers `initialize`, `notifications/initialized`, `notifications/cancelled`,
 * `ping`, `tools/list`, and `tools/call` directly without importing the MCP SDK.
 * Any unrecognized method triggers a one-way lazy replay into the real SDK.
 */
export function startFastStdio(options: FastStdioOptions): FastStdioHandle {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const version = options.version ?? packageVersion();

  const logProtocolError = () => {
    stderr.write("[memoir] PROTOCOL_ERROR\n");
  };

  const writeMessage = (msg: unknown) => {
    if (!stdout.writableEnded && !stdout.destroyed) {
      stdout.write(`${JSON.stringify(msg)}\n`);
    }
  };

  let closed = false;
  let stdinEnded = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  // In-flight request tracking for graceful EOF and notifications/cancelled.
  const inFlight = new Set<Promise<void>>();
  const cancelledIds = new Set<JsonRpcId>();

  // Saved handshake messages for one-way SDK replay if an unknown method arrives.
  let savedInitialize: unknown | null = null;
  let savedInitialized: unknown | null = null;

  // One-way SDK replay state.
  let sdkMode: "none" | "loading" | "active" = "none";
  let sdkQueue: unknown[] = [];
  let sdkTransport:
    | {
        onmessage?: (message: unknown) => void;
        onclose?: () => void;
        onerror?: (error: Error) => void;
        start(): Promise<void>;
        send(message: unknown): Promise<void>;
        close(): Promise<void>;
      }
    | undefined;
  let sdkServer:
    | { connect(transport: unknown): Promise<void>; close(): Promise<void> }
    | undefined;

  const maybeFinish = () => {
    if ((closed || stdinEnded) && inFlight.size === 0 && sdkMode !== "loading") {
      cleanup();
      resolveDone();
    }
  };

  const track = (work: Promise<void>) => {
    inFlight.add(work);
    void work.finally(() => {
      inFlight.delete(work);
      maybeFinish();
    });
  };

  const engageSdkReplay = (triggerMessage: unknown) => {
    sdkMode = "loading";
    sdkQueue.push(triggerMessage);
    const replayWork = (async () => {
      if (!options.createSdkServer) {
        // No SDK fallback factory supplied: answer -32601 Method not found for requests.
        sdkMode = "none";
        const queued = sdkQueue;
        sdkQueue = [];
        for (const msg of queued) {
          if (isPlainObject(msg) && isValidRequestId(msg.id)) {
            writeMessage({
              jsonrpc: JSONRPC_VERSION,
              id: msg.id,
              error: { code: -32601, message: "Method not found" },
            });
          }
        }
        return;
      }

      const swallowInitId =
        isPlainObject(savedInitialize) && isValidRequestId(savedInitialize.id)
          ? savedInitialize.id
          : null;
      let swallowedInit = swallowInitId === null;

      const transport = {
        onmessage: undefined as ((message: unknown) => void) | undefined,
        onclose: undefined as (() => void) | undefined,
        onerror: undefined as ((error: Error) => void) | undefined,
        async start(): Promise<void> {},
        async send(message: unknown): Promise<void> {
          if (
            !swallowedInit &&
            isPlainObject(message) &&
            message.id === swallowInitId
          ) {
            swallowedInit = true;
            return;
          }
          writeMessage(message);
        },
        async close(): Promise<void> {
          transport.onclose?.();
        },
      };
      sdkTransport = transport;
      sdkServer = await options.createSdkServer();
      await sdkServer.connect(transport);
      sdkMode = "active";

      if (savedInitialize !== null) {
        transport.onmessage?.(savedInitialize);
      }
      if (savedInitialized !== null) {
        transport.onmessage?.(savedInitialized);
      }
      const queued = sdkQueue;
      sdkQueue = [];
      for (const msg of queued) {
        transport.onmessage?.(msg);
      }
    })().catch(() => {
      logProtocolError();
      sdkMode = "none";
      sdkQueue = [];
    });
    track(replayWork);
  };

  const handleParsed = (parsed: unknown) => {
    // Match pinned SDK stdio transport: batches, primitives, and id:null are protocol errors with no reply.
    if (!isPlainObject(parsed)) {
      logProtocolError();
      return;
    }
    const msg = parsed as ParsedRpcMessage;
    if (msg.jsonrpc !== JSONRPC_VERSION) {
      logProtocolError();
      return;
    }
    const hasId = Object.hasOwn(msg, "id");
    if (hasId && !isValidRequestId(msg.id)) {
      logProtocolError();
      return;
    }
    if (typeof msg.method !== "string") {
      // Response or malformed message without method.
      if (sdkMode === "active") {
        sdkTransport?.onmessage?.(parsed);
      } else if (sdkMode === "loading") {
        sdkQueue.push(parsed);
      } else {
        logProtocolError();
      }
      return;
    }

    if (sdkMode === "active") {
      sdkTransport?.onmessage?.(parsed);
      return;
    }
    if (sdkMode === "loading") {
      sdkQueue.push(parsed);
      return;
    }

    const method = msg.method;
    const id = hasId ? (msg.id as JsonRpcId) : undefined;

    // Notifications (no id) NEVER receive a reply.
    if (id === undefined) {
      if (method === "notifications/initialized") {
        savedInitialized = parsed;
        return;
      }
      if (method === "notifications/cancelled") {
        if (
          isPlainObject(msg.params) &&
          isValidRequestId(msg.params.requestId)
        ) {
          cancelledIds.add(msg.params.requestId);
        }
        return;
      }
      // Unknown notification: ignore silently (matches SDK default for notifications).
      return;
    }

    if (method === "initialize") {
      savedInitialize = parsed;
      const params = isPlainObject(msg.params) ? msg.params : undefined;
      if (
        !params ||
        typeof params.protocolVersion !== "string" ||
        !isPlainObject(params.capabilities) ||
        !isPlainObject(params.clientInfo) ||
        typeof params.clientInfo.name !== "string" ||
        typeof params.clientInfo.version !== "string"
      ) {
        writeMessage({
          jsonrpc: JSONRPC_VERSION,
          id,
          error: {
            code: ERR_INVALID_PARAMS,
            message: "Invalid initialize parameters",
          },
        });
        return;
      }
      writeMessage({
        jsonrpc: JSONRPC_VERSION,
        id,
        result: {
          protocolVersion: negotiateProtocolVersion(params.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name: "memoir", version },
          instructions: SERVER_INSTRUCTIONS,
        },
      });
      options.onInitialize?.();
      return;
    }

    if (method === "ping") {
      writeMessage({
        jsonrpc: JSONRPC_VERSION,
        id,
        result: {},
      });
      return;
    }

    if (method === "tools/list") {
      writeMessage({
        jsonrpc: JSONRPC_VERSION,
        id,
        result: { tools: TOOL_DEFINITIONS },
      });
      return;
    }

    if (method === "tools/call") {
      const params = isPlainObject(msg.params) ? msg.params : undefined;
      if (
        !params ||
        typeof params.name !== "string" ||
        (params.arguments !== undefined && !isPlainObject(params.arguments))
      ) {
        writeMessage({
          jsonrpc: JSONRPC_VERSION,
          id,
          error: {
            code: ERR_INVALID_PARAMS,
            message: "Invalid tools/call parameters",
          },
        });
        return;
      }
      const toolName = params.name;
      // Pass params.arguments BY REFERENCE (never copy keys) so __proto__ survives to Ajv!
      const toolArgs = params.arguments;
      track(
        Promise.resolve()
          .then(() => options.onToolCall(toolName, toolArgs))
          .then(
            (result) => {
              if (cancelledIds.delete(id)) return;
              writeMessage({ jsonrpc: JSONRPC_VERSION, id, result });
            },
            (error) => {
              if (cancelledIds.delete(id)) return;
              writeMessage({
                jsonrpc: JSONRPC_VERSION,
                id,
                error: {
                  code: ERR_INTERNAL,
                  message:
                    error instanceof Error ? error.message : "Internal error",
                },
              });
            },
          ),
      );
      return;
    }

    // Any unrecognized method triggers one-way lazy replay into the real MCP SDK.
    engageSdkReplay(parsed);
  };

  // Raw Buffer framing on 0x0A so multibyte UTF-8 sequences never tear across chunks.
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let discardingOversized = false;

  const processLine = (lineBuf: Buffer) => {
    const trimmed =
      lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
        ? lineBuf.subarray(0, lineBuf.length - 1)
        : lineBuf;
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed.toString("utf8"));
    } catch {
      logProtocolError();
      return;
    }
    handleParsed(parsed);
  };

  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) {
        const rest = buf.subarray(offset);
        if (discardingOversized) return;
        if (pendingBytes + rest.length > MAX_LINE_BYTES) {
          pendingChunks = [];
          pendingBytes = 0;
          discardingOversized = true;
          logProtocolError();
          return;
        }
        pendingChunks.push(rest);
        pendingBytes += rest.length;
        return;
      }

      const slice = buf.subarray(offset, nl);
      offset = nl + 1;

      if (discardingOversized) {
        discardingOversized = false;
        continue;
      }
      if (pendingBytes + slice.length > MAX_LINE_BYTES) {
        pendingChunks = [];
        pendingBytes = 0;
        logProtocolError();
        continue;
      }
      const line =
        pendingChunks.length === 0
          ? slice
          : Buffer.concat([...pendingChunks, slice], pendingBytes + slice.length);
      pendingChunks = [];
      pendingBytes = 0;
      processLine(line);
    }
  };

  const onEnd = () => {
    // Trailing bytes without a final newline at EOF are ignored (matches SDK).
    pendingChunks = [];
    pendingBytes = 0;
    stdinEnded = true;
    maybeFinish();
  };

  const onError = () => {
    logProtocolError();
  };

  const cleanup = () => {
    stdin.off("data", onData);
    stdin.off("end", onEnd);
    stdin.off("close", onEnd);
    stdin.off("error", onError);
    if (sdkServer) {
      const srv = sdkServer;
      sdkServer = undefined;
      void srv.close().catch(() => {});
    }
  };

  stdin.on("data", onData);
  stdin.once("end", onEnd);
  stdin.once("close", onEnd);
  stdin.on("error", onError);
  if (stdin.readableEnded || stdin.destroyed) {
    onEnd();
  }

  return {
    done,
    close() {
      closed = true;
      maybeFinish();
    },
  };
}
